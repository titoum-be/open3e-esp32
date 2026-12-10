#include "net_prov.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_eth.h"
#include "esp_eth_mac_w5500.h"
#include "esp_eth_phy_w5500.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_netif_sntp.h"
#include "mdns.h"

#include "app_config.h"
#include "wg_link.h"

static const char *TAG = "net";

/* Waveshare ESP32-S3-ETH-8DI-8DO W5500 SPI Ethernet pin assignment. */
#define ETH_SPI_HOST      SPI2_HOST
#define ETH_SPI_CLOCK_MHZ 16
#define ETH_INT_GPIO      12
#define ETH_MOSI_GPIO     13
#define ETH_MISO_GPIO     14
#define ETH_SCLK_GPIO     15
#define ETH_CS_GPIO       16
#define ETH_RST_GPIO      39

static net_status_t status;
static esp_netif_t *netif_eth;
static char eth_hostname[CFG_STR_MAX];

static void start_time_sync(void)
{
    static bool started;
    if (started) {
        return;
    }
    sys_cfg_t sys;
    sys_cfg_get(&sys);
    if (sys.tz[0]) {
        setenv("TZ", sys.tz, 1);
        tzset();
    }
    esp_sntp_config_t cfg = ESP_NETIF_SNTP_DEFAULT_CONFIG("pool.ntp.org");
    if (esp_netif_sntp_init(&cfg) == ESP_OK) {
        started = true;
        ESP_LOGI(TAG, "time sync started (TZ=%s)", sys.tz);
    }
}

bool net_time_valid(void)
{
    time_t now = 0;
    time(&now);
    return now > 1672531200;
}

static void start_mdns(const char *hostname)
{
    static bool started;
    if (started) {
        return;
    }
    if (mdns_init() != ESP_OK) {
        return;
    }
    started = true;
    mdns_hostname_set(hostname);
    mdns_instance_name_set("open3e CAN gateway");
    mdns_service_add(NULL, "_http", "_tcp", 80, NULL, 0);
    ESP_LOGI(TAG, "mDNS: http://%s.local", hostname);
}

static void on_eth_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    if (base == ETH_EVENT) {
        switch (id) {
        case ETHERNET_EVENT_START:
            esp_netif_set_hostname(netif_eth, eth_hostname);
            start_mdns(eth_hostname);
            ESP_LOGI(TAG, "ethernet started (hostname=%s)", eth_hostname);
            break;
        case ETHERNET_EVENT_CONNECTED:
            ESP_LOGI(TAG, "ethernet link up");
            status.state = NET_STA_CONNECTING;
            break;
        case ETHERNET_EVENT_DISCONNECTED:
            ESP_LOGW(TAG, "ethernet link down");
            status.ip[0] = '\0';
            status.state = NET_STA_CONNECTING;
            wg_link_network_down();
            break;
        default:
            break;
        }
    } else if (base == IP_EVENT && id == IP_EVENT_ETH_GOT_IP) {
        ip_event_got_ip_t *e = data;
        snprintf(status.ip, sizeof(status.ip), IPSTR, IP2STR(&e->ip_info.ip));
        status.state = NET_STA_CONNECTED;
        status.retries = 0;
        ESP_LOGI(TAG, "ethernet connected, ip %s", status.ip);
        start_time_sync();
        wg_link_network_up();
    } else if (base == IP_EVENT && id == IP_EVENT_ETH_LOST_IP) {
        status.ip[0] = '\0';
        status.state = NET_STA_CONNECTING;
        wg_link_network_down();
    }
}

void net_prov_start(void)
{
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());

    wifi_cfg_t cfg;
    wifi_cfg_get(&cfg);
    snprintf(eth_hostname, sizeof(eth_hostname), "%s",
             cfg.hostname[0] ? cfg.hostname : "open3e");

    status.state = NET_STA_CONNECTING;
    snprintf(status.ssid, sizeof(status.ssid), "ethernet");

    esp_err_t isr_err = gpio_install_isr_service(0);
    if (isr_err != ESP_OK && isr_err != ESP_ERR_INVALID_STATE) {
        ESP_ERROR_CHECK(isr_err);
    }

    spi_bus_config_t buscfg = {
        .mosi_io_num = ETH_MOSI_GPIO,
        .miso_io_num = ETH_MISO_GPIO,
        .sclk_io_num = ETH_SCLK_GPIO,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
    };
    ESP_ERROR_CHECK(spi_bus_initialize(ETH_SPI_HOST, &buscfg, SPI_DMA_CH_AUTO));

    esp_netif_config_t netif_cfg = ESP_NETIF_DEFAULT_ETH();
    netif_eth = esp_netif_new(&netif_cfg);

    spi_device_interface_config_t spi_devcfg = {
        .mode = 0,
        .clock_speed_hz = ETH_SPI_CLOCK_MHZ * 1000 * 1000,
        .spics_io_num = ETH_CS_GPIO,
        .queue_size = 20,
    };

    eth_w5500_config_t w5500_config = ETH_W5500_DEFAULT_CONFIG(ETH_SPI_HOST, &spi_devcfg);
    w5500_config.base.int_gpio_num = ETH_INT_GPIO;
    w5500_config.base.poll_period_ms = 0;

    eth_mac_config_t mac_config = ETH_MAC_DEFAULT_CONFIG();
    eth_phy_config_t phy_config = ETH_PHY_DEFAULT_CONFIG();
    phy_config.reset_gpio_num = ETH_RST_GPIO;

    esp_eth_mac_t *mac = esp_eth_mac_new_w5500(&w5500_config, &mac_config);
    esp_eth_phy_t *phy = esp_eth_phy_new_w5500(&phy_config);

    esp_eth_handle_t eth_handle = NULL;
    esp_eth_config_t eth_cfg = ETH_DEFAULT_CONFIG(mac, phy);
    ESP_ERROR_CHECK(esp_eth_driver_install(&eth_cfg, &eth_handle));

    uint8_t eth_mac[6];
    ESP_ERROR_CHECK(esp_read_mac(eth_mac, ESP_MAC_ETH));
    ESP_ERROR_CHECK(esp_eth_ioctl(eth_handle, ETH_CMD_S_MAC_ADDR, eth_mac));
    snprintf(status.bssid, sizeof(status.bssid), MACSTR, MAC2STR(eth_mac));

    ESP_ERROR_CHECK(esp_netif_attach(netif_eth, esp_eth_new_netif_glue(eth_handle)));

    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        ETH_EVENT, ESP_EVENT_ANY_ID, on_eth_event, NULL, NULL));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        IP_EVENT, IP_EVENT_ETH_GOT_IP, on_eth_event, NULL, NULL));
    ESP_ERROR_CHECK(esp_event_handler_instance_register(
        IP_EVENT, IP_EVENT_ETH_LOST_IP, on_eth_event, NULL, NULL));

    ESP_ERROR_CHECK(esp_eth_start(eth_handle));
}

void net_prov_status(net_status_t *out)
{
    *out = status;
}

bool net_prov_is_setup_mode(void)
{
    return false;
}

char *net_prov_scan_json(void)
{
    return strdup("[]");
}
