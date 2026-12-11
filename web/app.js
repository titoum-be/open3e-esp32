"use strict";

/* Single-page UI for the open3e gateway.
 *
 * No framework and no build step: the whole thing is three files served from
 * the device's own flash, and a toolchain would have to be installed by anyone
 * who wants to change a label.
 */

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) n.append(k);
  return n;
};

/* After anything that restarts the device: wait until it answers again and
   only then reload, saying what is going on meanwhile.

   The page used to reload blindly after 20 seconds. A device that needs
   longer -- it scans every channel for the strongest access point, and in a
   boiler room the signal is weak -- then showed the browser's "not reachable"
   page, which looks exactly like a failed update. The natural reaction is to
   cut the power, and that is the one thing that must not happen: a new
   firmware runs on trial for a minute, and a reset inside that minute makes
   the bootloader go back to the old one. */
function waitForRestart(msgEl, done, trial = false) {
  const t0 = Date.now();
  const say = (text) => { if (msgEl) msgEl.textContent = text; };
  const tick = async () => {
    const s = Math.round((Date.now() - t0) / 1000);
    let st = null;
    /* Not before the device has had time to go down. */
    if (s >= 6) {
      try {
        const res = await fetch("/api/status", { cache: "no-store",
                                                 signal: AbortSignal.timeout(2500) });
        if (res.ok) st = await res.json();
      } catch { /* still restarting */ }
    }
    if (st && !(trial && st.pendingVerify)) {
      say(`${done} Device is back online, reloading page.`);
      setTimeout(() => location.reload(), 1500);
      return;
    }
    if (st) {
      say(`${done} New firmware is running on trial and will confirm automatically after one `
        + `minute (${s} s). Do not power off or restart until then, `
        + "or it will revert to the previous version.");
    } else if (s < 180) {
      say(`${done} Device is restarting (${s} s). This can take up to two minutes, `
        + "please do not power off.");
    } else {
      say(`${done} Device has not responded for ${Math.round(s / 60)} minutes. `
        + "Still retrying; if the IP changed, try http://open3e.local.");
    }
    setTimeout(tick, 3000);
  };
  tick();
}

/* The gateway keeps quiet while another device programs a control unit
   (commissioning, software update). Say so where the bus state is shown, with
   the frame that caused it, and offer the way out for somebody who knows the
   run is over. */
function renderGuard(g) {
  const out = $("s-guard");
  if (!out) return;
  out.replaceChildren();
  out.style.color = "";
  if (!g) { out.textContent = "–"; return; }
  const hex = (v, n) => "0x" + v.toString(16).toUpperCase().padStart(n, "0");
  if (g.active) {
    const min = Math.ceil(g.remainingS / 60);
    out.style.color = "var(--err)";
    out.append(`Polling paused: service ${hex(g.lastSid, 2)} on ${hex(g.lastId, 3)}, ` +
               `resumes in ${min} min `);
    const b = el("button", { className: "btn sec small", textContent: "Resume Now" });
    b.onclick = async () => {
      try {
        await api("/api/guard/release", { method: "POST" });
        toast("Polling resumed");
      } catch (e) { toast(e.message, "err"); }
    };
    out.append(b);
    return;
  }
  if (!g.enabled) { out.textContent = "disabled"; return; }
  out.textContent = g.holds
    ? `none, paused ${g.holds} time(s) (last service ${hex(g.lastSid, 2)} on ${hex(g.lastId, 3)})`
    : g.foreign ? `no programming, ${g.foreign} foreign request(s)` : "none";
}

async function api(path, opts = {}) {
  if (opts.body) opts.headers = { "Content-Type": "application/json", ...opts.headers };
  const res = await fetch(path, opts);
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { error: text }; }
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

let toastTimer;
function toast(msg, kind = "") {
  document.querySelector(".toast")?.remove();
  const t = el("div", { className: `toast ${kind}`, textContent: msg });
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), kind === "err" ? 8000 : 3500);
}

const fmtDuration = (s) => {
  const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} min`;
  return `${m} min`;
};
const fmtKiB = (b) => `${Math.round(b / 1024)} KiB`;

/* ------------------------------------------------------------------ */
/* Setup mode                                                          */

async function setupScan() {
  const sel = $("setup-ssid");
  sel.innerHTML = "<option value=''>Scanning…</option>";
  try {
    const nets = await api("/api/wifi/scan");
    sel.innerHTML = "";

    /* The endpoint answers with an object instead of an array when the scan
       itself failed. Saying so beats "no networks found", which sends people
       looking for a router problem that is not there. */
    if (!Array.isArray(nets)) {
      sel.append(el("option", { value: "", textContent: "Scan failed" }));
      toast(`Wi-Fi scan failed: ${nets.error || "unknown error"}`, "err");
      return;
    }
    if (!nets.length) {
      sel.append(el("option", { value: "", textContent: "No networks in range" }));
      return;
    }
    /* Strongest first: the list is long in a block of flats and the wanted
       network is almost always the closest one. */
    nets.sort((a, b) => b.rssi - a.rssi);
    for (const n of nets) {
      sel.append(el("option", {
        value: n.ssid,
        textContent: `${n.ssid}  (${n.rssi} dBm${n.secure ? "" : ", open"})`,
      }));
    }
  } catch (e) {
    sel.innerHTML = "";
    sel.append(el("option", { value: "", textContent: "Scan failed" }));
    toast(e.message, "err");
  }
}

function initSetup() {
  $("setup").hidden = false;
  setupScan();
  $("setup-rescan").onclick = setupScan;
  $("setup-hostname").oninput = (e) => {
    $("setup-host").textContent = `${e.target.value || "open3e"}.local`;
  };
  $("setup-save").onclick = async (e) => {
    /* A hidden network, or one the scan missed, is still reachable by name. */
    const ssid = $("setup-ssid-manual").value.trim() || $("setup-ssid").value;
    if (!ssid) return toast("Please select a network or enter an SSID.", "err");
    e.target.disabled = true;
    try {
      await api("/api/wifi", {
        method: "POST",
        body: JSON.stringify({
          ssid,
          pass: $("setup-pass").value,
          hostname: $("setup-hostname").value,
          apPass: $("setup-appass").value,
        }),
      });
      document.querySelector("#setup main").innerHTML =
        `<div class="card"><h2>Saved</h2><p>The device is restarting and connecting
         to <b>${ssid}</b>. It will then be reachable at
         <span class="mono">${$("setup-hostname").value || "open3e"}.local</span>.</p>
         <p class="hint">Reconnect to your regular network. If the connection fails,
         the setup hotspot will reappear after about one minute.</p></div>`;
    } catch (err) {
      e.target.disabled = false;
      toast(err.message, "err");
    }
  };
}

/* ------------------------------------------------------------------ */
/* Status                                                              */

function pill(node, ok, label) {
  node.textContent = label;
  node.className = `pill ${ok === true ? "ok" : ok === false ? "err" : "warn"}`;
}

function renderStatus(s) {
  $("s-ssid").textContent = s.net.ssid || "–";
  $("s-ip").textContent = s.net.ip || "–";
  $("s-rssi").textContent = s.net.rssi ? `${s.net.rssi} dBm` : "–";
  if (s.wireguard) {
    const w = s.wireguard;
    const labels = { disabled: "off", waiting: "waiting", connecting: "connecting…",
                     up: "connected", error: "error" };
    let txt = labels[w.state] || w.state;
    if (w.state === "up") {
      const age = w.handshakeAgeS || 0;
      txt += `, handshake ${age < 60 ? `${age} s` : fmtDuration(age)} ago`;
      if (w.endpointIp) txt += ` (${w.endpointIp})`;
    } else if (w.error) {
      txt += `: ${w.error}`;
    }
    const el = $("s-wg");
    if (el) {
      el.textContent = txt;
      el.style.color = w.state === "error" ? "var(--err)" : "";
    }
    const st = $("wg-state");
    if (st) {
      st.textContent = txt;
      st.style.color = w.state === "error" ? "var(--err)" : "";
    }
  }
  $("s-uptime").textContent = fmtDuration(s.uptimeS);
  /* Without a synchronised clock a trace can only be read against itself. Say
     so plainly rather than showing a plausible-looking wrong date. */
  $("s-clock").textContent = s.clockValid ? s.clock : "not set";
  $("s-clock").className = s.clockValid ? "v" : "v muted";

  /* The poll runs every five seconds and a doorbell press lasts one, so the
     state alone would rarely catch anything. The count is what actually
     confirms the wiring: press once, see it climb by one. */
  /* Verworfene Frames sind das Einzige hier, was still schiefgeht: der
     Empfang läuft weiter, nur mit Löchern. Deshalb hervorgehoben, sobald
     der Zähler nicht mehr null ist. */
  if (s.knx) {
    const el = $("knx-state");
    if (el) {
      el.textContent = !s.knx.enabled
        ? "off"
        : (s.knx.connected ? `connected as ${s.knx.address}` : "disconnected") +
          `, ${s.knx.sent} sent` +
          (s.knx.failures ? `, ${s.knx.failures} error(s)` : "") +
          (s.knx.error ? ` \u2014 ${s.knx.error}` : "");
      el.style.color = s.knx.enabled && s.knx.error ? "var(--err)" : "";
    }
  }

  if (s.raw) {
    const el = $("sys-rawstate");
    if (el) {
      el.textContent = !s.raw.enabled
        ? "off"
        : `${s.raw.nIds} ID(s), ${s.raw.frames} frames, ${s.raw.published} published` +
          (s.raw.dropped ? `, ${s.raw.dropped} dropped` : "");
      el.style.color = s.raw.dropped ? "var(--err)" : "";
    }
  }

  (s.contacts || []).forEach((c, i) => {
    const el = $(`ct${i}-state`);
    if (!el) return;
    const out = c.mode === "output";
    el.textContent = !c.enabled
      ? "off"
      : out
        ? `${c.active ? "ON" : "OFF"} for ${fmtDuration(c.sinceS)}` +
          ` · ${c.edges} toggle${c.edges === 1 ? "" : "s"}`
        : `${c.active ? "closed" : "open"} for ${fmtDuration(c.sinceS)}` +
          ` · ${c.edges} trigger${c.edges === 1 ? "" : "s"}`;
    const btn = $(`ct${i}-toggle`);
    if (btn) {
      btn.hidden = !(c.enabled && out);
      btn.textContent = c.active ? "Turn Off" : "Turn On";
      btn.dataset.gpio = c.pin;
      btn.dataset.on = c.active ? "0" : "1";
    }
  });

  $("s-canstate").textContent = s.can.state;
  /* The driver's busErrors total includes lost arbitration, which is not a
     fault. Show the real errors by kind, and the arbitration count on its
     own row, so a number that climbs only while the poller runs stops
     looking like a wiring problem. Older firmware has no breakdown; then the
     total is all there is. */
  const c = s.can;
  if (c.arbLost != null) {
    const kinds = [
      [c.crcErrors, "CRC"], [c.bitErrors, "Bit"], [c.stuffErrors, "Stuff"],
      [c.formErrors, "Form"], [c.ackErrors, "ACK"], [c.otherErrors, "other"],
    ].filter(([n]) => n);
    /* uncaptured: error interrupts with an empty capture register, which
       older firmware showed as "Bit" errors in segment 0 (#262). */
    const real = Math.max(0, c.busErrors - c.arbLost - (c.uncaptured || 0));
    $("s-buserr").textContent = kinds.length
      ? `${real} (${kinds.map(([n, k]) => `${n} ${k}`).join(", ")})` : `${real}`;
    $("s-arblost").textContent = c.arbLost;
    $("s-txretry").textContent = c.txRetries;
    $("s-errdir").textContent = c.rxErrors != null ? `${c.rxErrors} / ${c.txErrors}` : "–";
    /* The controller's segment codes, in the order a frame has them. */
    const segNames = {
      sof: "SOF", id: "ID", rtr: "RTR bit", ide: "IDE bit",
      reserved: "reserved bit", dlc: "DLC", data: "data field",
      crc: "CRC sequence", crcDelim: "CRC delimiter", ackSlot: "ACK slot",
      ackDelim: "ACK delimiter", eof: "EOF", intermission: "intermission",
      activeErrorFlag: "active error flag", passiveErrorFlag: "passive error flag",
      errorDelim: "error delimiter", superposition: "superposition",
      overloadFlag: "overload flag",
    };
    const segs = Object.entries(c.errSegments || {})
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${segNames[k] || (k.startsWith("seg") ? `Code ${k.slice(3)}` : k)} ${n}`);
    $("s-errseg").textContent = segs.length ? segs.join(", ") : "–";
  } else {
    $("s-buserr").textContent = c.busErrors;
    $("s-arblost").textContent = "–";
    $("s-txretry").textContent = "–";
    $("s-errdir").textContent = "–";
    $("s-errseg").textContent = "–";
  }
  /* TEC/REC climb long before the controller actually goes bus-off, so they
     are the earliest visible sign of a wiring or bitrate problem. */
  $("s-errcnt").textContent = `${s.can.txErrCount} / ${s.can.rxErrCount}`;
  /* Replies of the running exchange the receive interrupt could not queue:
     the one counter on this card that means data this firmware itself
     threw away. Broadcast traffic is not queued and not counted. */
  const missed = $("s-rxmissed");
  missed.textContent = s.can.rxMissed;
  missed.style.color = s.can.rxMissed ? "var(--err)" : "";
  $("s-recov").textContent = s.can.recoveries;
  /* What the controller samples with. Older firmware has no timing object. */
  const tm = s.can.timing;
  const tmTxt = !tm ? "–" : !tm.known ? "unknown"
    : `${tm.quanta} quanta, sample point ${(tm.samplePoint / 10).toFixed(1)}%, SJW ${tm.sjw}`
      + (tm.custom ? "" : " (default)");
  $("s-timing").textContent = tmTxt;
  const tms = $("can-timing-state");
  if (tms) tms.textContent = tmTxt;
  /* A single exchange is bounded to a few seconds; anything longer means one
     is stuck, and every other read will fail with "transport error" until it
     lets go. */
  const held = s.can.heldMs || 0;
  const holderEl = $("s-holder");
  holderEl.textContent = s.can.holder ? `${s.can.holder} (${(held / 1000).toFixed(0)} s)` : "free";
  holderEl.style.color = held > 20000 ? "var(--err)" : "";
  renderGuard(s.guard);

  $("s-mqtt").textContent = s.mqtt.connected ? "connected" : "disconnected";
  $("s-pub").textContent = s.mqtt.published;
  /* Shown wherever the page is, not only on the card: something that is
     overriding the installation's own regulation should not be easy to
     forget about. */
  const g = s.grid || {};
  /* "Aktiv, aber noch nie geschrieben" ist der Zustand, der wie Erfolg
     aussieht und keiner ist: eine falsche ECU-Adresse lässt den Hold starten,
     jeden Schreibvorgang scheitern und ihn nach fünf Versuchen verschwinden.
     Das hat hier einmal zwanzig Minuten Suche gekostet, weil nur "aktiv"
     dastand. */
  const nowrite = (active, writes) => active && !writes;
  const gs = $("gh-state");
  if (gs) {
    /* The charge loop shows its two readings next to the setpoint it chose,
       so a setpoint that looks odd can be checked against what it was
       derived from. */
    const loop = g.active && g.charge
      ? `Charging target ${g.charge} W: battery ${-(g.storagePower || 0)} W, `
        + `grid ${g.gridPower || 0} W, setpoint ${g.watts} W`
        + (g.readings ? "" : " — readings unavailable, keeping setpoint")
        + `, ${g.adjusts || 0} adjustment(s)`
      : `Active: ${g.watts} W grid setpoint`;
    gs.textContent = g.active
      ? `${loop}, ${fmtDuration(g.remainingS)} left`
        + ` · ${g.writes} write(s)` + (g.failures ? `, ${g.failures} error(s)` : "")
        + (nowrite(g.active, g.writes) ? " — no successful write yet, check ECU address" : "")
      : "Inactive — system controls itself.";
    gs.style.color = nowrite(g.active, g.writes) ? "var(--err)"
                   : g.active ? "var(--warn)" : "var(--muted)";
  }
  const ss = $("sh-state");
  if (ss) {
    const held = g.storage && g.storage !== "normal";
    const bad = nowrite(held, g.storageWrites);
    const stEn = { "steht still": "idle", "nur laden": "charge only", "nur entladen": "discharge only" };
    ss.textContent = held
      ? `Active: ${stEn[g.storage] || g.storage}, ${fmtDuration(g.storageRemainingS)} left`
        + ` · ${g.storageWrites ?? 0} write(s)`
        + (g.storageFailures ? `, ${g.storageFailures} error(s)` : "")
        + (bad ? " — no successful write yet, check ECU address" : "")
      : "Not held — manager decides.";
    ss.style.color = bad ? "var(--err)" : held ? "var(--warn)" : "var(--muted)";
  }
  $("s-ha").textContent = s.mqtt.haSensors + s.mqtt.haControls
    ? `${s.mqtt.haSensors} sensors, ${s.mqtt.haControls} controls`
    : "nothing published";
  $("s-points").textContent = s.poll.points;
  $("s-pollerr").textContent = s.poll.failures;
  /* An external client's UDS traffic (ioBroker.e3oncan over /api/rawread),
     apart from our own poller: "ohne Antwort" is the ECU missing a deadline,
     not a frame lost on the bus. */
  const rr = s.rawRead;
  const rrEl = $("s-rawread");
  if (rr && (rr.reads || rr.writes)) {
    let txt = `${rr.reads} read`;
    if (rr.noResponse) txt += `, ${rr.noResponse} no response`;
    if (rr.errors) txt += `, ${rr.errors} error(s)`;
    if (rr.writes) txt += `, ${rr.writes} written` + (rr.writeErrors ? ` (${rr.writeErrors} error(s))` : "");
    rrEl.textContent = txt;
    rrEl.style.color = (rr.errors || rr.writeErrors) ? "var(--err)" : "";
  } else {
    rrEl.textContent = "none";
    rrEl.style.color = "";
  }

  $("s-fw").textContent = s.firmware;
  /* The raw API has its own version, because external integrations check it
     rather than the firmware release -- the status page is where someone
     looks when an adapter reports a mismatch. */
  $("s-rawapi").textContent = s.rawApiVersion != null ? `Version ${s.rawApiVersion}` : "–";
  $("s-built").textContent = s.buildDate || "–";
  $("s-sha").textContent = s.elfSha || "–";
  $("s-db").textContent = s.dbLoaded ? `${s.dbVersion} (${s.dbCount})` : "not loaded";

  /* Without the database there are no names, no units and no decoding -- every
     datapoint reads "nicht in DB". That is worth saying once and clearly
     rather than leaving it to be inferred from the tables. */
  const warn = $("db-warn");
  const noNames = s.dbLoaded && Object.keys(didNames).length === 0;
  warn.hidden = !!s.dbLoaded && !noNames;
  if (noNames) {
    warn.innerHTML =
      "<b>Database is loaded, but no datapoint names arrived.</b> "
      + "Usually firmware and web UI versions do not match — update both to "
      + "the same release. The Build ID below should match <span class='mono'>make fwinfo</span>.";
  } else if (!s.dbLoaded) {
    warn.innerHTML =
      "<b>Datapoint database is not loaded.</b> Without it, there are no "
      + "names, units, or decoded values — everything appears as \"not in DB\". "
      + "Flash a matching update under <i>Settings → Maintenance</i>.";
  }

  $("ota-rollback").hidden = !s.pendingVerify;
  $("ota-part").textContent = `Running from partition ${s.partition}, version ${s.firmware}.`;

  pill($("hdr-can"), s.can.state === "running" ? true
       : s.can.state === "bus-off" ? false : null, `CAN ${s.can.state}`);
  pill($("hdr-mqtt"), s.mqtt.connected, s.mqtt.connected ? "MQTT" : "MQTT offline");
}

async function loadSysinfo() {
  let s;
  try { s = await api("/api/sysinfo"); } catch { return; }

  $("s-ram").textContent = fmtKiB(s.heap.internalFree);
  $("s-rammin").textContent = fmtKiB(s.heap.internalMin);
  $("s-psram").textContent = s.heap.psramFree ? fmtKiB(s.heap.psramFree) : "–";

  const busy = (s.taskList || []).filter((t) => t.name !== "IDLE" && t.name !== "IDLE0"
                                             && t.name !== "IDLE1");
  const load = busy.reduce((a, t) => a + t.cpu, 0);
  /* Two cores, so the idle tasks can account for up to 2000 per mille; the
     figure shown is the share that is not idle. */
  $("s-cpu").textContent = s.cpuAvailable ? `${(load / 10).toFixed(1)} %` : "measuring…";
  $("s-window").textContent = s.cpuAvailable
    ? `CPU shares measured over the last ${(s.windowMs / 1000).toFixed(0)} s · `
      + `${s.tasks} tasks`
    : `${s.tasks} tasks · CPU shares available on next sample`;

  const tbody = document.querySelector("#task-table tbody");
  tbody.innerHTML = "";
  for (const t of s.taskList || []) {
    /* Under 512 bytes of headroom is where a stack starts being a real risk. */
    const tight = t.stackFree < 512;
    tbody.append(el("tr", {},
      el("td", { className: "mono", textContent: t.name }),
      el("td", { className: "num", textContent: s.cpuAvailable ? `${(t.cpu / 10).toFixed(1)} %` : "–" }),
      el("td", { className: "num", textContent: `${Math.round(t.stackFree / 1024 * 10) / 10} KiB`,
                 style: tight ? "color:var(--err);font-weight:600" : "" }),
      el("td", { className: "num", textContent: t.prio }),
      el("td", { className: "small muted", textContent: t.core < 0 ? "both" : t.core }),
      el("td", { className: "small muted", textContent: t.state })));
  }
}

/* ------------------------------------------------------------------ */
/* Scan                                                                */

let scanning = false;

function renderScan(scan) {
  const busy = scan.phase === "ecus" || scan.phase === "dids";
  $("scan-progress").hidden = !busy && scan.phase === "idle";
  $("scan-start").disabled = busy;
  $("scan-abort").disabled = !busy;

  const pct = scan.total ? Math.min(100, (100 * scan.probed) / scan.total) : 0;
  $("scan-bar").style.width = `${pct}%`;

  if (scan.ecuLimitHit) {
    $("scan-msg").style.color = "var(--warn)";
  }
  let msg = scan.message || "";
  if (scan.phase === "ecus") {
    msg = `Scanning ECUs… ${scan.probed}/${scan.total}`
        + (scan.cobFirst !== undefined
           ? ` (0x${scan.cobFirst.toString(16).toUpperCase()}–`
             + `0x${scan.cobLast.toString(16).toUpperCase()})` : "");
  }
  else if (scan.phase === "dids") {
    msg = `Reading datapoints… ${scan.probed}/${scan.total} (DID ${scan.curDid}), `
        + `${scan.ecus} device(s) found`;
  }
  if (scan.ecuLimitHit) {
    msg += `  ⚠ More than ${scan.ecuLimit} devices responded; `
         + "additional devices were not recorded.";
  }
  if (busy && scan.stalledMs > 15000) {
    msg += `  ⚠ No progress for ${(scan.stalledMs / 1000).toFixed(0)} s — `
         + "a request is stalled. Check logs or 'Bus Held By' above.";
    $("scan-msg").style.color = "var(--err)";
  } else if (!scan.ecuLimitHit) {
    $("scan-msg").style.color = "";
  }
  $("scan-msg").textContent = msg;

  /* Refresh the device and datapoint views once a scan finishes, and probe
     the plant again: a new scan may have found a different installation. */
  if (scanning && !busy) loadSystem().then(() => probePlant()).catch(() => {});
  scanning = busy;
}

/* ------------------------------------------------------------------ */
/* System / devices                                                    */

let system = { devices: [] };
let points = [];
/* did -> name, fetched once. The scan result stores only numbers so it stays
   small enough to fit on the storage partition. `didDe` holds the German
   reading aid generated from a glossary at build time -- the English name
   stays the identifier everything else uses. */
let didNames = {};
let didDe = {};

async function loadNames() {
  if (Object.keys(didNames).length) return;
  const r = await api("/api/names").catch(() => ({}));

  /* Firmware and interface are updated separately -- that is the point of the
     fast web-only path -- so this endpoint has to accept both shapes it has
     had. Newer firmware answers {n:{...},de:{...}}, older answers a flat
     {did:name}. Without this, a half-updated device shows every datapoint as
     "unbekannt" and blames the database. */
  if (r && typeof r === "object" && r.n) {
    didNames = r.n;
    didDe = {};
  } else {
    didNames = r || {};
    didDe = {};
  }
}

async function loadSystem() {
  system = await api("/api/system").catch(() => ({ devices: [] }));
  const list = $("ecu-list");

  if (!system.devices?.length) {
    list.className = "muted small";
    list.textContent = "No scan performed yet.";
  } else {
    list.className = "tablewrap";
    list.innerHTML = "";
    const t = el("table");
    t.append(el("thead", {
      innerHTML: "<tr><th>Address</th><th>Name ({device})</th><th>Type</th>"
               + "<th>Function</th><th>Part No.</th><th>Serial Number</th>"
               + "<th>Software</th><th class='num'>Datapoints</th></tr>",
    }));
    const tb = el("tbody");
    for (const d of system.devices) {
      const name = el("input", { type: "text", value: d.name || "",
                                 placeholder: d.addrHex, style: "min-width:130px" });
      /* Renaming rewrites every topic that uses {device}, so it is saved
         explicitly on blur rather than on every keystroke. */
      name.onchange = async () => {
        try {
          await api("/api/devices", {
            method: "PUT",
            body: JSON.stringify([{ addr: d.addr, name: name.value.trim() || d.addrHex }]),
          });
          d.name = name.value.trim() || d.addrHex;
          toast("Name saved. MQTT topics using {device} updated.", "ok");
        } catch (e) { toast(e.message, "err"); }
      };
      tb.append(el("tr", {},
        el("td", { className: "mono", textContent: d.addrHex }),
        el("td", {}, name),
        el("td", { textContent: d.prop || "–" }),
        el("td", { className: "small muted", textContent: d.function || "–" }),
        el("td", { className: "mono small", textContent: d.ident || "–" }),
        el("td", { className: "mono small", textContent: d.vin || "–" }),
        el("td", { className: "mono small", textContent: d.sw || "–",
                   title: d.hw ? `Hardware: ${d.hw}` : "" }),
        el("td", { className: "num", textContent: d.dids.length })));
    }
    t.append(tb);
    list.append(t);
  }

  for (const sel of [$("pt-ecu"), $("dbg-ecu"), $("gh-ecu")]) {
    const prev = sel.value;
    sel.innerHTML = "";
    for (const d of system.devices || []) {
      sel.append(el("option", {
        value: d.addr,
        textContent: `${d.name || d.addrHex} – ${d.prop || "unknown"}`,
      }));
    }
    if (prev) sel.value = prev;
  }
  showTarget();
  renderPoints();
}

/* ------------------------------------------------------------------ */
/* Datapoint selection                                                 */

const pointKey = (ecu, did) => `${ecu}:${did}`;
let selection = new Map();   /* key -> config object */
const POINT_PAGE = 300;
let pointLimit = POINT_PAGE;

async function loadPoints() {
  points = await api("/api/points").catch(() => []);
  selection = new Map(points.map((p) =>
    [p.type === "em380" ? `em:${p.canId}`
     : p.type === "collect" ? `co:${p.did}`
     : pointKey(p.ecu, p.did), p]));
  /* Die evcc-Konfiguration hängt an genau dieser Auswahl, also mitziehen --
     auch wenn die Karte auf einem anderen Reiter liegt. */
  if (typeof renderEvcc === "function") renderEvcc();
}

function currentEcu() {
  return Number($("pt-ecu").value) || (system.devices?.[0]?.addr ?? 0);
}

/* Labels turn a bare number into a word, in Home Assistant only.
 *
 * The database names the values of the datapoints Viessmann documented as
 * enumerations; the rest are plain numbers, and a bypass reading of "2" means
 * nothing without the manual. Typing "0=zu, 1=offen, 2=automatisch" here makes
 * that datapoint a named choice instead of a spin box accepting 0..255.
 *
 * Stored inside the selection entry, so it travels with an export and needs no
 * second file. "*" applies to every numeric field of the datapoint, which is
 * what one wants when only one of them carries meaning; a name in front
 * ("BypassStatus: 0=zu, ...") restricts them to that field. */
function parseLabels(text) {
  const t = text.trim();
  if (!t) return undefined;
  let field = "*", body = t;
  const colon = t.indexOf(":");
  /* A colon names a field only when what precedes it is not itself a mapping. */
  if (colon > 0 && !t.slice(0, colon).includes("=")) {
    field = t.slice(0, colon).trim();
    body = t.slice(colon + 1);
  }
  const map = {};
  for (const part of body.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k !== "" && v !== "" && /^-?\d+$/.test(k)) map[k] = v;
  }
  return Object.keys(map).length ? { [field]: map } : undefined;
}

/* "10..60", "..60", "10.." or "Comfort: 10..60" -> {"*": {min, max}} or by field.
   Two dots rather than a dash, so a negative bound stays readable. */
function parseRange(text) {
  /* Several fields of one datapoint, each with its own limits:
     "Gradient: 0.2..3.5; Level: -13..40". */
  const parts = text.split(";").map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return undefined;
  const out = {};
  for (const t of parts) {
    let field = "*", body = t;
    const colon = t.indexOf(":");
    if (colon > 0) {
      field = t.slice(0, colon).trim();
      body = t.slice(colon + 1);
    }
    const m = body.trim().match(/^(-?\d+(?:[.,]\d+)?)?\s*\.\.\s*(-?\d+(?:[.,]\d+)?)?$/);
    if (!m || (m[1] === undefined && m[2] === undefined) || field === "") return undefined;
    const r = {};
    if (m[1] !== undefined) r.min = Number(m[1].replace(",", "."));
    if (m[2] !== undefined) r.max = Number(m[2].replace(",", "."));
    if (r.min !== undefined && r.max !== undefined && r.min > r.max) return undefined;
    out[field] = r;
  }
  return out;
}
function formatRange(range) {
  if (!range) return "";
  return Object.entries(range).map(([field, r]) => {
    const body = `${(r || {}).min ?? ""}..${(r || {}).max ?? ""}`;
    return field === "*" ? body : `${field}: ${body}`;
  }).join("; ");
}
function formatLabels(labels) {
  if (!labels) return "";
  const field = Object.keys(labels)[0];
  if (!field) return "";
  const body = Object.entries(labels[field]).map(([k, v]) => `${k}=${v}`).join(", ");
  return field === "*" ? body : `${field}: ${body}`;
}

function renderPoints() {
  const tbody = document.querySelector("#pt-table tbody");
  tbody.innerHTML = "";

  const ecu = currentEcu();
  const dev = (system.devices || []).find((d) => d.addr === ecu);
  if (!dev) {
    $("pt-count").textContent = "Run a bus scan first.";
    return;
  }

  const needle = $("pt-filter").value.trim().toLowerCase();
  const onlyActive = $("pt-only-active").checked;
  const onlyKnown = $("pt-only-known").checked;

  /* The table only ever lists the selected device, which is not obvious when
     several devices each return thousands of datapoints. */
  $("pt-scope").textContent =
    `Showing datapoints of ${dev.name || dev.addrHex}`
    + `${dev.prop ? ` (${dev.prop})` : ""} – ${dev.dids.length} found.`;

  let matched = 0, shown = 0;
  for (const entry of dev.dids) {
    /* [did, responseLength]; the name comes from the database, not the file. */
    const did = entry[0], len = entry[1];
    const name = didNames[did] || "";
    const dp = { did, len, name, known: name !== "" };
    const key = pointKey(ecu, dp.did);
    const cfg = selection.get(key);
    if (onlyActive && !cfg) continue;
    if (onlyKnown && !dp.known && !cfg) continue;
    /* Search the German label as well, so looking for "Vorlauf" works. */
    if (needle && !dp.name.toLowerCase().includes(needle)
        && !(didDe[dp.did] || "").toLowerCase().includes(needle)
        && !String(dp.did).includes(needle)) {
      continue;
    }
    matched++;
    /* Rendering thousands of rows at once makes the page unusable on a phone,
       so they arrive in pages rather than being silently cut off. */
    if (shown >= pointLimit) continue;
    shown++;

    const on = el("input", { type: "checkbox", checked: !!cfg });
    const iv = el("input", { type: "number", value: cfg?.interval ?? 60, min: 1,
                             style: "width:72px", disabled: !cfg });
    const mode = el("select", { disabled: !cfg, style: "width:104px" });
    mode.append(el("option", { value: "json", textContent: "JSON" }),
                el("option", { value: "flat", textContent: "flattened" }));
    mode.value = cfg?.mode ?? "json";
    const topic = el("input", { type: "text", value: cfg?.topic ?? "",
                                placeholder: dp.name, disabled: !cfg,
                                className: "topic" });
    const ha = el("input", { type: "checkbox", checked: cfg?.ha ?? true, disabled: !cfg });
    /* Off by default, as in open3e: a retained value survives the publisher,
       and a broker full of stale values is harder to notice than a missing
       one. For a point read once a day it is the difference between a value
       after a client restart and a value tomorrow (#13). */
    const retain = el("input", { type: "checkbox", checked: cfg?.retain ?? false, disabled: !cfg,
                                 title: "Publish retained" });
    const labels = el("input", {
      type: "text", value: formatLabels(cfg?.labels), disabled: !cfg,
      style: "width:186px", className: "mono small",
      placeholder: "0=closed, 1=open",
      title: "Maps numeric values to labels in Home Assistant, turning it into "
           + "a select list. Leave blank if numeric. Prefix with a field name "
           + "(\"BypassStatus: 0=closed, 1=open\") to target a single field.",
    });
    const range = el("input", {
      type: "text", value: formatRange(cfg?.range), disabled: !cfg,
      style: "width:92px", className: "mono small",
      placeholder: "10..60",
      title: "Write limits as min..max in datapoint units. Home Assistant "
           + "exposes only this range and writes outside it are rejected. "
           + "One side may be omitted (\"..60\"). Prefix with field name "
           + "(\"Comfort: 10..60\") to target one field.",
    });
    const valCell = el("td", { className: "mono small muted" });

    const sync = () => {
      for (const c of [iv, mode, topic, ha, retain, labels, range]) c.disabled = !on.checked;
      if (on.checked) {
        const lb = parseLabels(labels.value);
        const rg = parseRange(range.value);
        /* Visible rejection, so a typo does not silently mean "no limit". */
        range.style.borderColor = (range.value.trim() && !rg) ? "var(--err)" : "";
        selection.set(key, {
          ecu, did: dp.did, len: dp.len, enabled: true,
          interval: Number(iv.value) || 60,
          mode: mode.value, topic: topic.value, ha: ha.checked,
          ...(retain.checked ? { retain: true } : {}),
          ...(lb ? { labels: lb } : {}),
          ...(rg ? { range: rg } : {}),
        });
      } else {
        selection.delete(key);
      }
    };
    for (const c of [on, iv, mode, topic, ha, retain, labels, range]) c.onchange = sync;

    const readBtn = el("button", { className: "btn sec small", textContent: "read",
                                   style: "padding:2px 8px" });
    readBtn.onclick = async () => {
      valCell.textContent = "…";
      try {
        const r = await api(`/api/read?ecu=${ecu}&did=${dp.did}`);
        valCell.textContent = JSON.stringify(r.value);
        valCell.className = "mono small";
      } catch (e) {
        valCell.textContent = e.message;
        valCell.className = "mono small";
        valCell.style.color = "var(--err)";
      }
    };
    valCell.append(readBtn);

    tbody.append(el("tr", {},
      el("td", {}, on),
      el("td", { className: "num mono", textContent: dp.did }),
      el("td", {},
         el("span", { textContent: dp.name || "(unknown)" }),
         didDe[dp.did] ? el("div", { className: "small muted",
                                     textContent: didDe[dp.did] }) : "",
         /* An undocumented datapoint still answered the scan -- otherwise it
            would not be in this list at all. Showing the response length makes
            that visible instead of leaving "nicht in DB" to look like an error. */
         dp.known ? "" : el("span", {
           className: "pill warn small",
           style: "margin-left:6px",
           textContent: `not in DB · ${dp.len} B`,
           title: `This ECU responded to DID ${dp.did} with ${dp.len} bytes, `
                + `but it is not in the open3e database. `
                + `Read/published as hex string; writing is disabled.`,
         })),
      el("td", { className: "num" }, iv, el("span", { className: "muted small",
                                                      textContent: " s" })),
      el("td", {}, mode),
      el("td", {}, topic),
      el("td", {}, ha),
      el("td", {}, retain),
      el("td", {}, labels),
      el("td", {}, range),
      valCell));
  }

  const activeHere = [...selection.values()].filter((p) => p.ecu === ecu).length;
  const hidden = matched - shown;
  $("pt-more").hidden = hidden <= 0;
  $("pt-count").textContent =
    `Showing ${shown} of ${matched} matching datapoints`
    + (hidden > 0 ? ` (${hidden} more via search or filter)` : "")
    + ` · ${activeHere} active on this device, ${selection.size} total`;
}

async function saveSelection(btn) {
  btn.disabled = true;
  try {
    /* One file holds both the polled datapoints and the broadcast frames, so
       either screen saves the whole selection -- otherwise saving one would
       silently discard the other. */
    await api("/api/points", { method: "PUT", body: JSON.stringify([...selection.values()]) });
    toast(`Saved ${selection.size} entries.`, "ok");
    renderEvcc();
  } catch (e) {
    toast(e.message, "err");
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* Energy meter                                                        */

let meter = { frameList: [] };

async function loadMeter() {
  meter = await api("/api/em380").catch(() => ({ frameList: [] }));

  $("em-state").textContent = !meter.enabled ? "off (enable in Settings)"
    : meter.seen ? "receiving" : "waiting for frames";
  $("em-frames").textContent = meter.frames ?? "–";
  $("em-drop").textContent = meter.dropped ?? "–";
  $("em-pub").textContent = meter.published ?? "–";

  const tbody = document.querySelector("#em-table tbody");
  tbody.innerHTML = "";
  const onlySeen = $("em-only-seen").checked;
  let hidden = 0;
  for (const f of meter.frameList || []) {
    const key = `em:${f.canId}`;
    const cfg = selection.get(key);
    /* Half the CAN-IDs belong to the meter at the other CAN address, so they
       never arrive. Hiding them leaves only the rows that mean something --
       an active selection always stays visible. */
    if (onlySeen && f.value === undefined && !cfg) {
      hidden++;
      continue;
    }

    const on = el("input", { type: "checkbox", checked: !!cfg });
    const iv = el("input", { type: "number", value: cfg?.interval ?? 10, min: 1,
                             style: "width:72px", disabled: !cfg });
    const mode = el("select", { disabled: !cfg, style: "width:104px" });
    mode.append(el("option", { value: "json", textContent: "JSON" }),
                el("option", { value: "flat", textContent: "flattened" }));
    mode.value = cfg?.mode ?? "json";
    const topic = el("input", { type: "text", value: cfg?.topic ?? "",
                                placeholder: `E380/${f.name}`, disabled: !cfg });

    const sync = () => {
      for (const c of [iv, mode, topic]) c.disabled = !on.checked;
      if (on.checked) {
        selection.set(key, {
          type: "em380", canId: f.canId, enabled: true,
          interval: Number(iv.value) || 10,
          mode: mode.value, topic: topic.value,
        });
      } else {
        selection.delete(key);
      }
    };
    for (const c of [on, iv, mode, topic]) c.onchange = sync;

    tbody.append(el("tr", {},
      el("td", {}, on),
      el("td", { className: "mono", textContent: f.canIdHex }),
      el("td", { className: "small muted", textContent: String(f.address) }),
      el("td", { textContent: f.name || "–" }),
      el("td", { className: "num" }, iv, el("span", { className: "muted small",
                                                      textContent: " s" })),
      el("td", {}, mode),
      el("td", {}, topic),
      el("td", { className: "mono small",
                 /* No value means this frame has never arrived -- either no
                    meter on the bus, or only one of the two CAN addresses. */
                 textContent: f.value === undefined ? "–" : JSON.stringify(f.value),
                 style: f.value === undefined ? "opacity:.5" : "" })));
  }
  if (hidden) {
    tbody.append(el("tr", {}, el("td", {
      colSpan: 8, className: "small muted",
      textContent: `${hidden} frame(s) hidden because none have been received yet.`,
    })));
  }
}

/* ------------------------------------------------------------------ */
/* CAN trace                                                           */

let traceFrames = [];

const parseId = (v) => {
  const n = parseInt(String(v).trim(), String(v).trim().startsWith("0x") ? 16 : 16);
  return Number.isFinite(n) ? n : 0;
};

async function traceStatus() {
  let st;
  try { st = await api("/api/trace"); } catch { return null; }
  $("tr-state").textContent = st.running ? "running" : (st.captured ? "stopped" : "ready");
  $("tr-count").textContent = `${st.stored} / ${st.capacity}`;
  /* How far back the ring reaches, from the rate actually observed -- the
     number that decides whether a triggered event has any usable lead-up. */
  if (st.elapsedMs > 5000 && st.captured) {
    const fps = st.captured / (st.elapsedMs / 1000);
    const span = st.capacity / Math.max(fps, 0.1) / 60;
    $("tr-span").textContent = `${fps.toFixed(0)}/s · ring holds ${span.toFixed(0)} min`;
  } else {
    $("tr-span").textContent = "";
  }
  $("tr-drop").textContent = st.dropped || "0";
  $("tr-own-skipped").textContent = st.excludeOwn ? (st.skippedOwn || "0") : "off";
  $("tr-time").textContent = `${(st.elapsedMs / 1000).toFixed(0)} s`;
  $("tr-start").disabled = st.running;
  $("tr-stop").disabled = !st.running;

  const ts = $("tr-trig-state");
  if (st.trigger === "none") {
    ts.textContent = "none";
    ts.style.color = "";
  } else if (st.learning) {
    ts.textContent = `learning (${st.learnLeftS} s left)`;
    ts.style.color = "";
  } else if (st.triggered && st.event) {
    /* The buffer is frozen around the event now, so say what it was rather
       than just that something happened. */
    const e = st.event;
    const idHex = `0x${e.canId.toString(16).toUpperCase()}`;
    const at = `at ${(e.us / 1e6).toFixed(1)} s`;
    let what;
    if (e.kind === "newId") {
      what = `${idHex} is new — never seen during learning phase. `
           + `Data ${e.data}.`;
      ts.textContent = `${idHex} new`;
    } else if (e.kind === "byteChange") {
      what = `${idHex}, byte ${e.byte}: ${e.was} → ${e.now}. This byte was `
           + `constant throughout learning. Data ${e.data}.`;
      ts.textContent = `${idHex} byte ${e.byte}`;
    } else {
      const name = didNames[e.did] || "not in DB";
      what = `${idHex} writes DID ${e.did} (${name}), data ${e.data}.`;
      ts.textContent = `${idHex} → DID ${e.did}`;
    }
    ts.style.color = "var(--err)";
    $("tr-summary").textContent = `Triggered ${at}: ${what}`;
  } else {
    ts.textContent = st.running ? "waiting…" : "not triggered";
    ts.style.color = "";
  }
  return st;
}

/* Reassemble ISO-TP and name what the exchange was.
 *
 * Done here rather than in firmware on purpose: this is the part that wants
 * changing while hunting for a particular behaviour, and the web interface can
 * be replaced in seconds where firmware cannot. */
function decodeExchanges(frames) {
  const partial = new Map();   // canId -> { need, bytes }
  const collectSeen = new Set();
  const out = [];

  /* 0x77 is open3e's experimental write service. It answers with the same SID
     rather than SID+0x40, so request and response are not distinguishable by
     the service byte alone. On an E3 bus this is what the control traffic
     actually uses -- watching only for 0x2E finds nothing. */
  /* What the backend gateway writes into the storage: the control mode, the
     power setpoint at the grid connection point, and the charge/discharge
     limits. A change in any of these is the event worth catching. */
  const CONTROL_DIDS = new Set([2188, 2226, 2239]);

  const SERVICES = {
    0x22: "Read", 0x62: "Read Reply",
    0x2E: "WRITE", 0x6E: "Write ACK",
    0x77: "WRITE (0x77)",
    0x7F: "Abgelehnt",
  };

  for (const [us, id, tx, hex] of frames) {
    const b = [];
    for (let i = 0; i + 1 < hex.length; i += 2) b.push(parseInt(hex.substr(i, 2), 16));
    if (!b.length) continue;

    /* A frame starting 0x21 is ambiguous: it is either a Viessmann collect
       broadcast (type byte 0xB0..0xBF in position 3) or the first consecutive
       frame of an ISO-TP message. On 0x441/0x451 it is the latter, and the
       payload there happens to carry <did><0xBx> at exactly that offset -- so
       the type-byte test alone throws away the control traffic we are after.
       Only treat it as collect when no reassembly is in flight for that ID. */
    if (b[0] === 0x21 && !partial.has(id) &&
        b.length > 4 && b[3] >= 0xb0 && b[3] < 0xc0) {
      collectSeen.add(id);
      continue;
    }

    const pci = b[0] & 0xf0;
    let msg = null;
    if (pci === 0x00) {
      msg = b.slice(1, 1 + (b[0] & 0x0f));
    } else if (pci === 0x10) {
      partial.set(id, { need: ((b[0] & 0x0f) << 8) | b[1], bytes: b.slice(2) });
      continue;
    } else if (pci === 0x20) {
      const p = partial.get(id);
      if (!p) continue;
      p.bytes.push(...b.slice(1));
      if (p.bytes.length < p.need) continue;
      msg = p.bytes.slice(0, p.need);
      partial.delete(id);
    } else {
      continue;   /* flow control carries no payload */
    }
    if (!msg || !msg.length) continue;

    const sid = msg[0];
    const svc = SERVICES[sid];
    if (!svc) continue;

    const toHex = (a) => a.map((x) => x.toString(16).padStart(2, "0")).join("");

    /* Service 0x77 does not use the plain SID+DID+data layout of 0x22/0x2E:
     *
     *   77 <counter lo> <counter hi> <tag> [01 82 <block> <block> ...]
     *   block := <did lo> <did hi> <0xB0+len> <data>
     *
     * The counter is shared by both control channels and rises monotonically;
     * the tag names the channel. When 01 82 follows, blocks come after it,
     * otherwise the message is a four-byte acknowledgement. Reading msg[1..2]
     * as a DID -- as 0x22 and 0x2E allow -- yields nonsense here. Verified
     * against a 21603-frame capture: 2018 of 2018 messages decode, and every
     * one of the 1979 blocks resolves to a known DID. */
    if (sid === 0x77) {
      if (msg.length >= 6 && msg[4] === 0x01 && msg[5] === 0x82) {
        /* Two bytes and nothing more is a request: the DID being asked for,
           with no length byte and no payload. The answer comes back on the
           partner channel as the same DID plus data. */
        if (msg.length === 8) {
          const q = msg[6] | (msg[7] << 8);
          out.push({
            us, ecu: id, tx, svc: "Read (0x77)", sid, did: q,
            name: didNames[q] || "", write: false, raw: false, data: "",
          });
          continue;
        }
        let o = 6, any = false;
        while (o + 3 <= msg.length) {
          const bdid = msg[o] | (msg[o + 1] << 8);
          const lc = msg[o + 2];
          if ((lc & 0xf0) !== 0xb0) break;
          /* 0xB0 means the length follows; a 0xC1 there in turn means it
             follows one byte later. Without this, every message carrying a
             block longer than 15 bytes falls back to raw hex. */
          let n = lc & 0x0f, head = 3;
          if (n === 0) {
            if (o + 3 >= msg.length) break;
            if (msg[o + 3] === 0xc1) {
              if (o + 4 >= msg.length) break;
              n = msg[o + 4]; head = 5;
            } else { n = msg[o + 3]; head = 4; }
          }
          if (o + head + n > msg.length) break;
          /* Tag 0x42 answers a 0x41 request, 0x43 is sent unbidden. Only the
             latter carries the setpoints the backend pushes at the storage, so
             flagging every 0x77 as a write would bury them under telemetry. */
          out.push({
            us, ecu: id, tx, sid, did: bdid,
            svc: msg[3] === 0x42 ? "Reply (0x77)" : "Report (0x77)",
            name: didNames[bdid] || "", raw: false,
            write: msg[3] === 0x43 && CONTROL_DIDS.has(bdid),
            data: toHex(msg.slice(o + head, o + head + n)),
          });
          o += head + n;
          any = true;
        }
        if (any) continue;
      }
      /* The 4-byte form carries no DID: bytes 1..2 are a 16-bit counter shared
         by both control channels, byte 3 tags the channel. */
      if (msg.length === 4) {
        out.push({
          us, ecu: id, tx, svc: "0x77 Ack", sid, did: null, write: false, raw: false,
          name: `Counter ${msg[1] | (msg[2] << 8)}, Channel 0x${msg[3].toString(16)}`,
          data: toHex(msg.slice(1)),
        });
        continue;
      }
      out.push({ us, ecu: id, tx, svc, sid, did: null, name: "", write: true,
                 raw: true, data: toHex(msg.slice(1)) });
      continue;
    }

    /* A response arrives on the request address plus 0x10, so both halves of
       an exchange are attributed to the same ECU. */
    const isResponse = sid === 0x62 || sid === 0x6e || sid === 0x7f;
    const ecu = isResponse ? id - 0x10 : id;
    const plainLayout = sid !== 0x7f;
    const did = plainLayout ? ((msg[1] << 8) | msg[2]) : null;

    out.push({
      us, ecu, tx, svc, sid, did,
      name: did !== null ? (didNames[did] || "") : "",
      data: toHex(msg.slice(plainLayout ? 3 : 1)),
      write: sid === 0x2e,
      raw: false,
    });
  }
  decodeExchanges.collectIds = [...collectSeen];
  return out;
}

/* Reduce the trace to the moments where something actually changed.
 *
 * Nearly all of this bus is periodic telemetry repeating identical bytes --
 * in a 255 s capture, 1979 messages carried 43 distinct datapoints. The event
 * worth finding is a single value moving somewhere in that stream, which is
 * invisible when every repetition is listed. Keyed per (ECU, DID) so a value
 * that changes is judged against its own history, not the row above it. */
function onlyChanges(rows) {
  const last = new Map();
  const out = [];
  for (const e of rows) {
    if (e.did === null) continue;      /* quittances carry no value to compare */
    const key = `${e.ecu}.${e.did}`;
    const prev = last.get(key);
    if (prev === e.data) continue;
    last.set(key, e.data);
    out.push(prev === undefined ? { ...e, first: true } : { ...e, prev });
  }
  return out;
}

/* Set once the debug tab is wired; called again whenever the ECU list is
   refilled, which happens after this runs. */
let showTarget = () => {};

function renderTrace() {
  const onlyWrites = $("tr-writes").checked;
  const changesOnly = $("tr-changes").checked;
  const all = decodeExchanges(traceFrames);
  let rows = all.filter((e) => !onlyWrites || e.write);
  if (changesOnly) rows = onlyChanges(rows);

  const tbody = document.querySelector("#tr-table tbody");
  tbody.innerHTML = "";
  for (const e of rows.slice(-300)) {
    tbody.append(el("tr", {},
      el("td", { className: "num mono small", textContent: (e.us / 1e6).toFixed(3) }),
      el("td", { className: "mono", textContent: `0x${e.ecu.toString(16).toUpperCase()}` }),
      el("td", { className: "small muted", textContent: e.tx ? "from us" : "from bus" }),
      el("td", { textContent: e.svc,
                 style: e.write ? "color:var(--err);font-weight:600" : "" }),
      el("td", { className: "num mono", textContent: e.did ?? "–" }),
      el("td", {},
         el("span", { textContent: e.raw ? "(Format 0x77, roh)"
                                         : (e.name || (e.did !== null ? "(not in DB)" : "")) }),
         (e.did !== null && didDe[e.did])
           ? el("div", { className: "small muted", textContent: didDe[e.did] }) : ""),
      e.prev !== undefined
        ? el("td", { className: "mono small" },
             el("span", { className: "muted", textContent: e.prev || "–" }),
             " → ",
             el("b", { textContent: e.data || "–" }))
        : el("td", { className: "mono small" },
             el("span", { textContent: e.data || "–" }),
             e.first ? el("span", { className: "small muted", textContent: "  (initial)" }) : "")));
  }

  const writes = rows.filter((e) => e.write).length;
  const co = decodeExchanges.collectIds || [];
  $("tr-summary").textContent =
    `${traceFrames.length} frames → ${all.length} UDS exchanges`
    + (changesOnly ? `, ${rows.length} with changed values` : "")
    + (onlyWrites ? "" : `, ${writes} control writes`)
    + (co.length ? ` · Broadcast (Collect) on ${co.map((i) => "0x" + i.toString(16).toUpperCase()).join(", ")}`
                   + " — decoded in Passive Data tab" : "")
    + (rows.length > 300 ? " · showing last 300 only" : "");
}

async function traceLoad() {
  const btn = $("tr-load");
  btn.disabled = true;
  try {
    traceFrames = [];
    /* Paged: a full ring is tens of thousands of frames and one response would
       be several megabytes. */
    for (let from = 0; ; from += 500) {
      const page = await api(`/api/trace/frames?from=${from}&count=500`);
      if (!page.length) break;
      traceFrames.push(...page);
      if (page.length < 500 || traceFrames.length >= 20000) break;
    }
    renderTrace();
  } catch (e) {
    toast(e.message, "err");
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* Broadcast channel (collect)                                          */

async function loadCollect() {
  let c;
  try {
    c = await api("/api/broadcast");
  } catch (e) {
    /* Not swallowed: a dash with no reason reads the same as a quiet bus, and
       the two want completely different things done about them. */
    $("co-msgs").textContent = "Error";
    $("co-bad").textContent = e.message;
    $("co-msgs").style.color = "var(--err)";
    return;
  }
  $("co-msgs").style.color = "";

  /* "aus" rather than 0: the receiver being switched off and the bus being
     silent look identical in a counter, and only one of them is a setting. */
  $("co-msgs").textContent = c.enabled ? (c.messages ?? 0) : "Disabled";
  $("co-drop").textContent = c.dropped ?? "–";
  $("co-bad").textContent = c.enabled ? (c.incomplete ?? 0) : "–";

  const tbody = document.querySelector("#co-table tbody");
  tbody.innerHTML = "";
  for (const d of c.dids || []) {
    const key = `co:${d.did}`;
    const cfg = selection.get(key);

    const on = el("input", { type: "checkbox", checked: !!cfg });
    const iv = el("input", { type: "number", value: cfg?.interval ?? 10, min: 1,
                             style: "width:72px", disabled: !cfg });
    const mode = el("select", { disabled: !cfg, style: "width:104px" });
    mode.append(el("option", { value: "json", textContent: "JSON" }),
                el("option", { value: "flat", textContent: "flattened" }));
    mode.value = cfg?.mode ?? "json";
    const topic = el("input", { type: "text", value: cfg?.topic ?? "",
                                placeholder: `collect/${d.name}`, disabled: !cfg });

    const sync = () => {
      for (const x of [iv, mode, topic]) x.disabled = !on.checked;
      if (on.checked) {
        selection.set(key, {
          type: "collect", did: d.did, len: d.len, enabled: true,
          interval: Number(iv.value) || 10,
          mode: mode.value, topic: topic.value,
        });
      } else {
        selection.delete(key);
      }
    };
    for (const x of [on, iv, mode, topic]) x.onchange = sync;

    tbody.append(el("tr", {},
      el("td", {}, on),
      el("td", { className: "num mono", textContent: d.did }),
      el("td", {}, el("span", { textContent: d.name || "(not in DB)" }),
         d.name ? "" : el("span", { className: "pill warn small",
                                    style: "margin-left:6px",
                                    textContent: `${d.len} B` }),
         didDe[d.did] ? el("div", { className: "small muted",
                                    textContent: didDe[d.did] }) : ""),
      el("td", { className: "num", textContent: d.count }),
      el("td", { className: "num" }, iv, el("span", { className: "muted small",
                                                      textContent: " s" })),
      el("td", {}, mode),
      el("td", {}, topic),
      el("td", { className: "mono small",
                 textContent: d.value === undefined ? "–" : JSON.stringify(d.value) })));
  }
  if (!(c.dids || []).length) {
    tbody.append(el("tr", {}, el("td", {
      colSpan: 8, className: "small muted",
      textContent: c.enabled
        ? "Nothing received yet — is anything transmitting on this CAN ID?"
        : "Inactive. Enable above.",
    })));
  }
}

/* ------------------------------------------------------------------ */
/* evcc                                                                */

/* Which datapoint delivers which value evcc wants.
 *
 * A curated table, not a derivation: the open3e database carries neither the
 * field names nor the sign conventions, so both were read off a running
 * Vitocharge VX3 and are pinned here.
 *
 * `field` is null for a datapoint that is a bare scalar -- those publish at
 * their own topic in flat mode and as a plain JSON value in json mode, so
 * there is nothing to pick out of them. */
const EVCC_ROLES = [
  { key: "grid", did: 1603, field: "ActivePower", usage: "grid",
    label: "Grid Power", name: "PointOfCommonCouplingPower" },
  { key: "pv", did: 1690, field: "ActivePower cumulated", usage: "pv",
    label: "PV Power", name: "ElectricalEnergySystemPhotovoltaicStatus" },
  { key: "battery", did: 1836, field: null, usage: "battery",
    label: "Battery Power", name: "ElectricalEnergyStorageCurrentPower" },
  { key: "soc", did: 1664, field: null, usage: "battery",
    label: "State of Charge", name: "ElectricalEnergyStorageStateOfCharge" },
];

/* @topic-expansion-start
   Mirror of mqtt_pub_topic() in main/mqtt_pub.c. That function is the
   authority; this exists because the generated configuration has to name the
   exact topics the firmware publishes to, and the browser already holds
   everything needed to work them out. test/test_topic.js keeps the two from
   drifting apart -- a mismatch here produces a configuration evcc accepts and
   then silently never fills. */
function expandTopic(base, format, ecu, did, didName, device, override) {
  /* A per-datapoint override replaces the formatted part, not the base. */
  if (override) return `${base}/${override}`;

  let out = `${base}/`;
  const f = format || "{didName}";
  for (let i = 0; i < f.length; ) {
    if (f[i] !== "{") { out += f[i++]; continue; }
    const close = f.indexOf("}", i);
    const body = close < 0 ? "" : f.slice(i + 1, close);
    const colon = body.indexOf(":");
    const name = colon < 0 ? body : body.slice(0, colon);
    const spec = colon < 0 ? "" : body.slice(colon + 1);
    let sub = null;
    if (close < 0) { out += f[i++]; continue; }
    if (name === "didName") {
      sub = didName || "";
    } else if (name === "didNumber") {
      /* The documented spec is {didNumber:04d}; any 0-prefixed spec is a
         zero-padded width. */
      const width = spec.startsWith("0") ? parseInt(spec, 10) || 0 : 0;
      sub = String(did).padStart(width, "0");
    } else if (name === "ecuAddr") {
      if (spec.includes("X")) sub = ecu.toString(16).toUpperCase().padStart(3, "0");
      else if (spec.includes("x")) sub = ecu.toString(16).padStart(3, "0");
      else sub = String(ecu);            /* open3e's plain int */
    } else if (name === "device") {
      sub = device || "";
    }
    /* An unknown placeholder is copied through, so a typo shows up in the
       topic instead of vanishing -- same as the firmware does. */
    if (sub === null) { out += f[i++]; continue; }
    out += sub;
    i = close + 1;
  }
  return out;
}
/* @topic-expansion-end */

/* Where one role's value actually lands, and how to pick it out. */
/* Aus den Eingabefeldern, nicht aus dem letzten Speichern: so zeigt der
   Erzeuger, was mit den gerade eingetragenen Einstellungen herauskäme. */
function mqttField(id, dflt) {
  const el = $(id);
  return (el && el.value) ? el.value : dflt;
}

function evccSource(role, cfg, didName, device) {
  const base = mqttField("mq-base", "open3e");
  const topic = expandTopic(base, mqttField("mq-format", "{didName}"),
                            cfg.ecu, role.did, didName, device, cfg.topic);
  if (cfg.mode === "flat") {
    /* Every scalar leaf is its own topic with a bare value; a datapoint that
       is itself a scalar publishes at the topic directly. */
    return { topic: role.field ? `${topic}/${role.field}` : topic, jq: null };
  }
  /* json: one topic per datapoint. A complex type is an object, a scalar is a
     plain JSON value with nothing to select. */
  const jq = role.field
    ? (/[^A-Za-z0-9_]/.test(role.field) ? `."${role.field}"` : `.${role.field}`)
    : null;
  return { topic, jq };
}

function yamlStr(s) { return `"${String(s).replace(/"/g, '\\"')}"`; }

function evccConfig() {
  const found = [], missing = [];
  for (const role of EVCC_ROLES) {
    let hit = null;
    for (const cfg of selection.values()) {
      if (cfg.did === role.did && cfg.enabled && !cfg.type) { hit = cfg; break; }
    }
    if (!hit) { missing.push(role); continue; }
    const dev = (system.devices || []).find((d) => d.addr === hit.ecu);
    const src = evccSource(role, hit, didNames[role.did] || role.name,
                           dev ? dev.name : "");
    /* Three poll intervals, so a single missed reading does not make evcc
       drop the value -- floored at a minute because evcc re-reads far more
       often than this gateway polls. */
    const timeout = Math.max(60, (Number(hit.interval) || 60) * 3);
    found.push({ role, cfg: hit, ...src, timeout });
  }
  return { found, missing };
}

function evccYaml() {
  const { found, missing } = evccConfig();
  const get = (k) => found.find((f) => f.role.key === k);
  const grid = get("grid"), pv = get("pv"), bat = get("battery"), soc = get("soc");
  const cmnd = mqttField("mq-cmnd", "open3e/cmnd");
  const L = [];

  const reading = (f, indent) => {
    const p = " ".repeat(indent);
    L.push(`${p}source: mqtt`);
    L.push(`${p}topic: ${yamlStr(f.topic)}`);
    if (f.jq) L.push(`${p}jq: ${yamlStr(f.jq)}`);
    L.push(`${p}timeout: ${f.timeout}s`);
  };

  L.push("# Generated by this gateway. Topics and field names reflect this");
  L.push("# device's actual datapoint selection, not a static template.");
  L.push("#");
  L.push("# Sign convention: evcc expects positive for import / PV / battery discharge");
  L.push("# (matching open3e), so no scale: -1 is added.");
  if (missing.length) {
    L.push("#");
    L.push("# MISSING: " + missing.map((r) => `${r.label} (DID ${r.did})`).join(", "));
    L.push("# Enable these datapoints under Datapoints and save to populate config.");
  }
  L.push("");
  L.push("meters:");

  if (grid) {
    L.push("  - name: vx3grid");
    L.push("    type: custom");
    L.push("    power:");
    reading(grid, 6);
  }
  if (pv) {
    L.push("  - name: vx3pv");
    L.push("    type: custom");
    L.push("    power:");
    reading(pv, 6);
  }
  if (bat || soc) {
    L.push("  - name: vx3battery");
    L.push("    type: custom");
    if (bat) { L.push("    power:"); reading(bat, 6); }
    if (soc) { L.push("    soc:"); reading(soc, 6); }
    if (bat && soc) {
      /* Ausdrücklich, statt sich auf den Speicher-ECU aus den
         Systemeinstellungen zu verlassen: ist der nicht gesetzt, landet der
         Befehl auf der Vorgabe 0x680, und die trägt auf einer Anlage mit
         Wärmepumpe keinen der beiden Datenpunkte. Der Hold meldet sich dann
         als aktiv, schreibt nie, und verschwindet nach fünf Fehlversuchen.
         An einer laufenden Anlage nachgemessen. */
      const addr = "0x" + bat.cfg.ecu.toString(16).toUpperCase().padStart(3, "0");
      L.push("");
      L.push("    # Control. evcc invokes batteryMode with a number:");
      L.push("    # 1 = normal, 2 = hold (no discharge), 3 = charge (from grid).");
      L.push("    #");
      L.push(`    # Address ${addr} is specified explicitly in every payload.`);
      L.push("    # Watchdog is required: evcc only sends batteryMode on change, while");
      L.push("    # gateway holds expire after at most 1 hour as a safety timeout.");
      L.push("    batterymodes: [normal, hold, charge]");
      L.push("    batterymode:");
      L.push("      source: watchdog");
      L.push("      timeout: 20m");
      L.push("      reset: 1");
      L.push("      set:");
      L.push("        source: switch");
      L.push("        switch:");
      const cases = [
        [1, "normal -- stop hold, system resumes normal control",
         `{"mode":"grid","addr":"${addr}","stop":true}`],
        [2, "hold -- do not discharge, PV charging allowed",
         `{"mode":"storage","addr":"${addr}","storage":"nur laden","seconds":3600}`],
        [3, "charge -- charge from grid; adjust power as needed",
         `{"mode":"grid","addr":"${addr}","watts":-2000,"seconds":3600}`],
      ];
      for (const [n, why, payload] of cases) {
        L.push(`          # ${why}`);
        L.push(`          - case: ${n}`);
        L.push("            set:");
        L.push("              source: mqtt");
        L.push(`              topic: ${yamlStr(cmnd)}`);
        L.push(`              payload: '${payload}'`);
      }
    }
  }

  L.push("");
  L.push("site:");
  L.push("  meters:");
  if (grid) L.push("    grid: vx3grid");
  if (pv) L.push("    pv:\n      - vx3pv");
  if (bat || soc) L.push("    battery:\n      - vx3battery");
  return L.join("\n") + "\n";
}

function renderEvcc() {
  const out = $("evcc-yaml");
  if (!out) return;
  const { found, missing } = evccConfig();
  out.textContent = found.length ? evccYaml()
    : "No matching datapoint active – see below.";

  const st = $("evcc-status");
  st.innerHTML = "";
  for (const role of EVCC_ROLES) {
    const f = found.find((x) => x.role.key === role.key);
    const li = document.createElement("div");
    li.className = "kv";
    li.innerHTML = `<div class="k">${role.label}</div><div class="v ${f ? "" : "muted"}">`
      + (f ? `DID ${role.did} ✓` : `DID ${role.did} missing`) + "</div>";
    st.appendChild(li);
  }
  const hint = $("evcc-missing");
  hint.hidden = missing.length === 0;
  if (missing.length) {
    hint.innerHTML = "Inactive: "
      + missing.map((r) => `<b>${r.label}</b> – DID ${r.did} <span class="mono">${r.name}</span>`).join(", ")
      + ". Enable under <i>Datapoints</i> and save to generate the configuration.";
  }
  const ctl = $("evcc-control");
  const hasBoth = found.some((f) => f.role.key === "battery")
               && found.some((f) => f.role.key === "soc");
  ctl.hidden = hasBoth;
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */

/* Oberfläche und Firmware werden getrennt aktualisiert -- der Dateiweg für die
   Weboberfläche ist laut README der Alltagsfall. Damit kann die Seite
   Bedienelemente für Funktionen zeigen, die die laufende Firmware nicht hat.
   Das ist genau einmal passiert und sah aus wie ein Fehler der Oberfläche:
   Kontaktname eintragen, "Einstellungen gespeichert", neu laden, Feld leer.
   Also wird jeder Abschnitt gegen das abgeglichen, was /api/settings
   tatsächlich liefert -- fehlt er dort, kann die Firmware ihn nicht. */
const CAPS = {};

function markUnsupported(cardId, present, what) {
  CAPS[cardId] = present;
  const card = $(cardId);
  if (!card) return;
  let note = card.querySelector(".cap-note");
  if (present) {
    if (note) note.remove();
    for (const el of card.querySelectorAll("input,select,button")) el.disabled = false;
    return;
  }
  if (!note) {
    note = document.createElement("div");
    note.className = "warnbox cap-note";
    note.innerHTML = `<b>This firmware does not support ${what}.</b> These fields
      are disabled because entered values would be ignored. Update under
      <i>Settings → Maintenance</i>.`;
    card.insertBefore(note, card.querySelector("h2").nextSibling);
  }
  for (const el of card.querySelectorAll("input,select,button")) el.disabled = true;
}

function markFieldsUnsupported(ids, present, noteId, text) {
  CAPS[noteId] = present;
  let note = $(noteId);
  for (const id of ids) {
    const el = $(id);
    if (el) el.disabled = !present;
  }
  if (present) {
    if (note) note.remove();
    return;
  }
  if (!note) {
    const anchor = $(ids[0]);
    if (!anchor) return;
    note = document.createElement("p");
    note.id = noteId;
    note.className = "small";
    note.style.color = "var(--warn)";
    note.textContent = text + " Fields are locked; update firmware.";
    (anchor.closest("label") || anchor).insertAdjacentElement("afterend", note);
  }
}

async function loadSettings() {
  const s = await api("/api/settings");
  $("mq-enabled").checked = s.mqtt.enabled;
  $("mq-host").value = s.mqtt.host;
  $("mq-port").value = s.mqtt.port;
  $("mq-user").value = s.mqtt.user;
  $("mq-pass").placeholder = s.mqtt.hasPass ? "unchanged" : "";
  $("mq-base").value = s.mqtt.baseTopic;
  $("mq-format").value = s.mqtt.format;
  $("mq-cmnd").value = s.mqtt.cmndTopic;
  $("ha-on").checked = s.mqtt.haDiscovery;
  $("ha-per-ecu").checked = !!s.mqtt.haPerEcu;
  $("ha-prefix").value = s.mqtt.haPrefix;
  const wg = s.wireguard || {};
  $("wg-enabled").checked = !!wg.enabled;
  $("wg-endpoint").value = wg.endpoint || "";
  $("wg-port").value = wg.port || 51820;
  $("wg-address").value = wg.address || "";
  $("wg-netmask").value = wg.netmask || "255.255.255.0";
  $("wg-keepalive").value = wg.keepalive ?? 25;
  $("wg-default").checked = wg.defaultRoute === true;
  $("wg-pub").value = wg.publicKey || "";
  $("wg-self").value = wg.devicePublicKey || "";
  $("wg-priv").value = "";
  $("wg-priv").placeholder = wg.hasPrivateKey ? "unchanged" : "";
  $("wg-psk").value = "";
  $("wg-psk").placeholder = wg.hasPresharedKey ? "unchanged" : "";
  markUnsupported("card-wg", "wireguard" in s, "WireGuard");
  $("sys-write").checked = s.system.writeEnabled;
  $("sys-rawwrite").checked = s.system.rawWriteEnabled;
  $("sys-rawids").value = s.system.rawCanIds || "";
  $("sys-em380").checked = s.system.em380Enabled;
  $("sys-guard").checked = s.system.busGuard !== false;
  markFieldsUnsupported(["sys-guard"], "busGuard" in s.system, "guard-unsupported",
                        "Bus guard for foreign diagnostics is not supported by this firmware.");
  $("co-on").checked = s.system.collectEnabled;
  $("co-id").value = s.system.collectCanIds || "0x451,0x441";
  $("sys-tz").value = s.system.tz;
  $("can-sp").value = s.system.canSamplePoint ? s.system.canSamplePoint / 10 : "";
  $("can-sjw").value = s.system.canSjw || "";
  markUnsupported("card-timing", "canSamplePoint" in s.system, "CAN bit timing");
  /* Die rohe API sitzt mitten in der System-Karte zwischen Feldern, die jede
     Firmware kennt -- also einzeln sperren statt die ganze Karte. */
  markFieldsUnsupported(["sys-rawwrite", "sys-rawids"],
                        "rawWriteEnabled" in s.system, "raw-note",
                        "Raw writes and raw relay are not supported by this firmware.");
  markUnsupported("card-contacts", "contacts" in s.system, "contact inputs");
  markUnsupported("card-knx", "knx" in s.system, "KNX");
  renderEvcc();
  (s.system.contacts || []).forEach((c, i) => {
    if (!$(`ct${i}-on`)) return;
    $(`ct${i}-on`).checked = c.enabled;
    $(`ct${i}-mode`).value = c.mode || "input";
    $(`ct${i}-name`).value = c.name || "";
    $(`ct${i}-class`).value = c.deviceClass || "";
    $(`ct${i}-wire`).value = c.wire || "gnd";
    $(`ct${i}-rel`).value = c.releaseMs || 150;
    $(`ct${i}-alow`).value = c.activeLow ? "low" : "high";
    $(`ct${i}-ga`).value = c.knxGa || "";
    contactModeChanged(i);
  });
  const k = s.system.knx || {};
  $("knx-on").checked = !!k.enabled;
  $("knx-mode").value = k.mode || "tunnelling";
  $("knx-gw").value = k.gateway || "";
  $("knx-port").value = k.port || 3671;
  $("knx-src").value = k.source || "";
  $("dbg-wstate").textContent =
    (s.system.writeEnabled
      ? "Write access is enabled."
      : "Write access is disabled – enable in Settings.") +
    (s.system.rawWriteEnabled ? " Raw write is also enabled." : "");
}

/* Show the fields that belong to the chosen direction. The row keeps its
   shape otherwise, so switching back and forth does not reflow the card. */
function contactModeChanged(i) {
  const out = $(`ct${i}-mode`).value === "output";
  const row = $(`ct${i}-mode`).closest(".row");
  row.querySelectorAll(".ct-in").forEach((el) => { el.hidden = out; });
  row.querySelectorAll(".ct-out").forEach((el) => { el.hidden = !out; });
  $(`ct${i}-name`).placeholder = out ? `Output ${i + 1}` : `Input ${i + 1}`;
}

[0, 1].forEach((i) => {
  const sel = $(`ct${i}-mode`);
  if (sel) sel.addEventListener("change", () => contactModeChanged(i));
  const btn = $(`ct${i}-toggle`);
  if (btn) btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      await api("/api/output", { method: "POST", body: JSON.stringify({
        gpio: Number(btn.dataset.gpio), on: btn.dataset.on === "1" }) });
      /* The pin task applies it within a few milliseconds; refreshing right
         away shows the new state instead of waiting a whole poll. */
      setTimeout(poll, 200);
    } catch (e) {
      toast(`Switch failed: ${e.message || e}`, "err");
    } finally {
      btn.disabled = false;
    }
  });
});

async function saveSettings() {
  const body = {
    mqtt: {
      enabled: $("mq-enabled").checked,
      host: $("mq-host").value,
      port: Number($("mq-port").value) || 1883,
      user: $("mq-user").value,
      baseTopic: $("mq-base").value,
      format: $("mq-format").value,
      cmndTopic: $("mq-cmnd").value,
      haDiscovery: $("ha-on").checked,
      haPerEcu: $("ha-per-ecu").checked,
      haPrefix: $("ha-prefix").value,
    },
    ...(CAPS["card-wg"] === false ? {} : { wireguard: {
      enabled: $("wg-enabled").checked,
      endpoint: $("wg-endpoint").value.trim(),
      port: Number($("wg-port").value) || 51820,
      address: $("wg-address").value.trim(),
      netmask: $("wg-netmask").value.trim() || "255.255.255.0",
      keepalive: Number($("wg-keepalive").value) || 0,
      defaultRoute: $("wg-default").checked,
      publicKey: $("wg-pub").value.trim(),
    } }),
    system: {
      writeEnabled: $("sys-write").checked,
      ...(CAPS["raw-note"] === false ? {} : {
        rawWriteEnabled: $("sys-rawwrite").checked,
        rawCanIds: $("sys-rawids").value,
      }),
      em380Enabled: $("sys-em380").checked,
      ...(CAPS["guard-unsupported"] === false ? {} : {
        busGuard: $("sys-guard").checked,
      }),
      tz: $("sys-tz").value,
      ...(CAPS["card-timing"] === false ? {} : {
        canSamplePoint: Math.round((Number($("can-sp").value) || 0) * 10),
        canSjw: Number($("can-sjw").value) || 0,
      }),
      ...(CAPS["card-contacts"] === false ? {} : { contacts: [0, 1].map((i) => ({
        enabled: $(`ct${i}-on`).checked,
        mode: $(`ct${i}-mode`).value,
        activeLow: $(`ct${i}-alow`).value === "low",
        name: $(`ct${i}-name`).value,
        deviceClass: $(`ct${i}-class`).value,
        wire: $(`ct${i}-wire`).value,
        releaseMs: Number($(`ct${i}-rel`).value) || 150,
        knxGa: $(`ct${i}-ga`).value,
      })) }),
      ...(CAPS["card-knx"] === false ? {} : { knx: {
        enabled: $("knx-on").checked,
        mode: $("knx-mode").value,
        gateway: $("knx-gw").value,
        port: Number($("knx-port").value) || 3671,
        source: $("knx-src").value,
      } }),
    },
  };
  /* Only send the password when one was actually typed, so the stored value
     survives an unrelated settings change. */
  if ($("mq-pass").value) body.mqtt.pass = $("mq-pass").value;
  if (body.wireguard) {
    if ($("wg-priv").value) body.wireguard.privateKey = $("wg-priv").value.trim();
    if ($("wg-psk").value) body.wireguard.presharedKey = $("wg-psk").value.trim();
  }

  try {
    await api("/api/settings", { method: "PUT", body: JSON.stringify(body) });
    $("mq-pass").value = "";
    $("wg-priv").value = "";
    $("wg-psk").value = "";
    toast("Settings saved.", "ok");
    loadSettings();
  } catch (e) {
    toast(e.message, "err");
  }
}

/* ------------------------------------------------------------------ */

function initApp() {
  $("app").hidden = false;

  /* Ausdrücklich "header nav": der Selektor "nav button" fängt sonst auch die
     Unter-Navigation der Einstellungen mit, und die hat kein data-tab -- der
     erste Klick dort liefe auf tab-undefined. */
  for (const b of document.querySelectorAll("header nav button")) {
    b.onclick = () => {
      document.querySelectorAll("header nav button").forEach((x) => x.classList.remove("active"));
      document.querySelectorAll("main > section").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      $(`tab-${b.dataset.tab}`).classList.add("active");
      if (b.dataset.tab === "plant") onPlantShown();
    };
  }
  $("plant-probe").onclick = () => probePlant();
  $("plant-ha-points").onclick = (e) => plantHaPoints(e.currentTarget);
  $("plant-ctl-add").onclick = (e) => plantCtlAdd(e.currentTarget);
  $("plant-ha-card").onclick = (e) => plantHaCard(e.currentTarget);
  /* navigator.clipboard exists only on https or localhost; the gateway is
     plain http on the LAN, so the old selection-based copy is the real path. */
  $("plant-ha-copy").onclick = () => {
    const ta = $("plant-ha-yaml");
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    if (ok) {
      toast("YAML copied.", "ok");
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(ta.value).then(() => toast("YAML copied.", "ok"),
                                                   () => toast("Please copy selected text manually.", "err"));
    } else {
      toast("Please copy selected text manually (Ctrl+C).", "err");
    }
  };
  $("plant-ha-download").onclick = () => {
    if (!plantProfile || !plantProfile.drawable) return;
    const blob = new Blob([plantBackgroundSvg(plantProfile)], { type: "image/svg+xml" });
    const a = el("a", { href: URL.createObjectURL(blob), download: "plant.svg" });
    document.body.append(a);
    a.click();
    a.remove();
  };

  /* Unterteilung der Einstellungen. Der zuletzt geöffnete Bereich wird
     gemerkt: wer an MQTT arbeitet, landet nach jedem Neuladen sonst wieder
     bei Anbindung und sucht sich zurück. */
  const subButtons = document.querySelectorAll(".subnav button");
  const showSub = (name) => {
    let hit = false;
    for (const b of subButtons) {
      const on = b.dataset.sub === name;
      b.classList.toggle("active", on);
      const panel = $(`sub-${b.dataset.sub}`);
      if (panel) panel.classList.toggle("active", on);
      hit = hit || on;
    }
    return hit;
  };
  for (const b of subButtons) {
    b.onclick = () => {
      showSub(b.dataset.sub);
      try { localStorage.setItem("settingsSub", b.dataset.sub); } catch (e) { /* egal */ }
    };
  }
  try {
    const last = localStorage.getItem("settingsSub");
    if (last) showSub(last);
  } catch (e) { /* privater Modus: dann eben immer Anbindung */ }

  $("diag-run").onclick = async () => {
    const out = $("diag-out"), btn = $("diag-run");
    out.hidden = false;
    out.innerHTML = "<p class='muted small'>Running… loopback test, then "
                  + "listening across four bitrates.</p>";
    btn.disabled = true;
    try {
      const d = await api("/api/candiag", { method: "POST" });
      const best = (d.rates || []).reduce((a, b) => (b.frames > (a?.frames ?? -1) ? b : a), null);

      /* The two tests answer different questions, so the verdict combines
         them rather than reporting each in isolation. */
      let verdict, kind;
      if (!d.loopback) {
        kind = "err";
        verdict = "The controller did not even receive its own loopback frame. "
                + "This indicates a firmware or pin configuration issue, not wiring.";
      } else if (!best || best.frames === 0) {
        kind = "err";
        verdict = "Controller is OK, but zero frames arrived at any bitrate. "
                + "Check CANH/CANL polarity, wiring, termination, or whether the peer is active.";
      } else if (best.bitrate !== 250000) {
        kind = "warn";
        verdict = `Frames arrived at ${best.bitrate / 1000} kbps instead of 250 kbps. `
                + "The bus is running at an unexpected bitrate for E3 devices.";
      } else {
        kind = "ok";
        verdict = "Wiring and bitrate are good — frames are being received. "
                + "If TX errors remain high, no node is ACKing transmissions (check termination).";
      }
      if (best && best.bitrate === 250000 && best.repeats > best.frames / 2) {
        verdict += ` In listen-only mode the same frame repeated ${best.repeats} times: `
          + "this gateway is the only other node on the bus (normal when listening without ACK).";
      } else if (best && best.bitrate === 250000) {
        verdict += best.errors
          ? ` Listen-only saw ${best.errors} bus error(s) in 2 s (noise on wire or RX path).`
          : " Listen-only saw zero bus errors in 2 s.";
      }

      const rows = (d.rates || []).map((r) =>
        `<tr><td class="mono">${r.bitrate / 1000} kbps</td>`
        + `<td class="num">${r.frames}</td>`
        + `<td class="num">${r.errors ?? 0}</td>`
        + `<td class="mono small">${r.ids.length ? r.ids.join(", ") : "–"}</td></tr>`).join("");

      out.innerHTML =
        `<p class="pill ${kind}" style="display:inline-block">Loopback: `
        + `${d.loopback ? "passed" : "failed"}</p>`
        + `<div class="warnbox" style="margin-top:10px">${verdict}</div>`
        + '<div class="tablewrap"><table><thead><tr><th>Bitrate</th>'
        + '<th class="num">Frames in 2 s</th><th class="num">Bus Errors in 2 s</th>'
        + '<th>Observed CAN IDs</th></tr></thead>'
        + `<tbody>${rows}</tbody></table></div>`;
    } catch (e) {
      out.innerHTML = `<div class="warnbox">${e.message}</div>`;
    }
    btn.disabled = false;
  };

  $("scan-start").onclick = async () => {
    const mode = $("scan-mode").value;
    const lo = parseId($("scan-lo").value), hi = parseId($("scan-hi").value);
    const addrs = Math.max(1, hi - lo + 1);
    if (addrs > 256 && !confirm(
        `${addrs} addresses will be queried — discovery alone takes `
      + `about ${Math.ceil(addrs * 0.2 / 60)} minutes, followed by datapoint `
      + "probing per device. Continue?")) return;
    if (mode === "full" && !confirm(
        "A full scan takes 10 to 20 minutes per device and occupies the CAN bus. "
      + "Start anyway?")) return;
    try {
      await api("/api/scan", {
        method: "POST",
        body: JSON.stringify({
          mode,
          cobFirst: parseId($("scan-lo").value),
          cobLast: parseId($("scan-hi").value),
        }),
      });
      scanning = true;
      toast("Scan started.", "ok");
    } catch (e) { toast(e.message, "err"); }
  };
  $("scan-abort").onclick = () => api("/api/scan/abort", { method: "POST" });
  $("scan-wide").onclick = () => {
    $("scan-lo").value = "0x000";
    $("scan-hi").value = "0x7FF";
  };

  /* Any change of scope starts the paging over, otherwise switching devices
     would keep whatever page depth the previous one was scrolled to. */
  const rerender = () => { pointLimit = POINT_PAGE; renderPoints(); };
  $("pt-ecu").onchange = rerender;
  $("pt-filter").oninput = rerender;
  $("pt-only-active").onchange = rerender;
  $("pt-only-known").onchange = rerender;
  $("pt-more").onclick = () => { pointLimit += POINT_PAGE; renderPoints(); };
  $("pt-save").onclick = () => saveSelection($("pt-save"));
  $("em-save").onclick = () => saveSelection($("em-save"));
  $("co-save-sel").onclick = () => saveSelection($("co-save-sel"));
  $("co-save").onclick = async () => {
    try {
      await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify({ system: {
          collectEnabled: $("co-on").checked,
          collectCanIds: $("co-id").value,
        } }),
      });
      toast("Applied.", "ok");
      setTimeout(loadCollect, 500);
    } catch (e) { toast(e.message, "err"); }
  };
  $("em-only-seen").onchange = () => loadMeter().catch(() => {});

  $("set-save").onclick = saveSettings;
  $("evcc-copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText($("evcc-yaml").textContent);
      toast("Copied.", "ok");
    } catch (e) {
      /* Ohne HTTPS gibt es keine Ablage-API; dann markieren statt scheitern. */
      const r = document.createRange();
      r.selectNodeContents($("evcc-yaml"));
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(r);
      toast("Selected – copy with Ctrl+C.", "warn");
    }
  };
  $("crash-clear").onclick = async () => {
    try {
      await api("/api/crash", { method: "DELETE" });
      $("crash-box").hidden = true;
      toast("Discarded.", "ok");
    } catch (e) { toast(e.message, "err"); }
  };

  $("dev-restart").onclick = async () => {
    if (!confirm("Restart the device?")) return;
    await api("/api/restart", { method: "POST" }).catch(() => {});
    toast("Restarting…");
  };
  $("dev-forget").onclick = async () => {
    if (!confirm(
        "Clear Wi-Fi credentials? The device will restart into setup mode.")) return;
    await api("/api/wifi/forget", { method: "POST" }).catch(() => {});
  };

  /* fetch() reports no upload progress, so the firmware upload uses XHR: a
     megabyte over a basement Wi-Fi link takes long enough that a silent wait
     looks like a hang. */
  const otaFile = $("ota-file");
  otaFile.onchange = () => { $("ota-start").disabled = !otaFile.files.length; };

  $("ota-start").onclick = () => {
    const file = otaFile.files[0];
    if (!file) return;
    if (!confirm(
        `Upload ${file.name} (${Math.round(file.size / 1024)} KiB)?\n\n`
      + "The device will restart afterwards. Running firmware stays untouched "
      + "until completion.")) return;

    const bar = $("ota-bar"), msg = $("ota-msg");
    $("ota-progress").hidden = false;
    $("ota-start").disabled = true;
    otaFile.disabled = true;

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/ota");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = (100 * e.loaded) / e.total;
      bar.style.width = `${pct}%`;
      msg.textContent = `${Math.round(e.loaded / 1024)} of `
                      + `${Math.round(e.total / 1024)} KiB (${Math.round(pct)}%)`;
    };
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) {
        bar.style.width = "100%";
        toast("Update uploaded, restarting…", "ok");
        waitForRestart(msg, "Uploaded.", true);
      } else {
        msg.textContent = body.error || `Failed (HTTP ${xhr.status})`;
        toast(msg.textContent, "err");
        $("ota-start").disabled = false;
        otaFile.disabled = false;
      }
    };
    xhr.onerror = () => {
      msg.textContent = "Connection lost during upload.";
      toast(msg.textContent, "err");
      $("ota-start").disabled = false;
      otaFile.disabled = false;
    };
    xhr.send(file);
  };

  /* Upload with progress; fetch() cannot report it. */
  const upload = (url, blob, bar, msg, onDone) => new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    /* Without this a request the device never answers just spins forever and
       the page looks stuck with no explanation. */
    xhr.timeout = 120000;
    xhr.ontimeout = () => {
      if (onDone) onDone(false, { error: "Timeout – device did not respond." }, 0);
      resolve(false);
    };
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable || !bar) return;
      const pct = (100 * e.loaded) / e.total;
      bar.style.width = `${pct}%`;
      if (msg) {
        msg.textContent = `${Math.round(e.loaded / 1024)} of `
                        + `${Math.round(e.total / 1024)} KiB (${Math.round(pct)} %)`;
      }
    };
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      const ok = xhr.status >= 200 && xhr.status < 300;
      if (onDone) onDone(ok, body, xhr.status);
      resolve(ok);
    };
    xhr.onerror = () => { if (onDone) onDone(false, {}, 0); resolve(false); };
    xhr.send(blob);
  });

  const fsFiles = $("fs-files");
  fsFiles.onchange = () => { $("fs-upload").disabled = !fsFiles.files.length; };
  $("fs-upload").onclick = async () => {
    const files = [...fsFiles.files];
    $("fs-upload").disabled = true;
    let done = 0;
    for (const f of files) {
      $("fs-msg").textContent = `Uploading ${f.name} …`;
      const path = `/data/www/${encodeURIComponent(f.name)}`;
      const ok = await upload(`/api/fs?path=${path}`, f, null, null,
        (ok, body) => { if (!ok) toast(`${f.name}: ${body.error || "failed"}`, "err"); });
      if (ok) done++;
    }
    $("fs-msg").textContent = `${done} of ${files.length} file(s) replaced.`
                            + (done ? " Reload page to see changes." : "");
    if (done) toast("Uploaded. Press Ctrl+F5 to reload.", "ok");
    $("fs-upload").disabled = false;
  };

  const stFile = $("st-file");
  stFile.onchange = () => { $("st-upload").disabled = !stFile.files.length; };
  $("st-upload").onclick = async () => {
    const f = stFile.files[0];
    if (!f) return;
    if (!confirm(
        `Write ${f.name} (${Math.round(f.size / 1024)} KiB) to storage partition?\n\n`
      + "Selection and scan results are preserved automatically. "
      + "The device will restart afterwards.")) return;
    $("st-progress").hidden = false;
    $("st-upload").disabled = true;
    await upload("/api/storage", f, $("st-bar"), $("st-msg"), (ok, body, status) => {
      if (ok) {
        waitForRestart($("st-msg"), "Written.");
      } else {
        $("st-msg").textContent = body.error || `Failed (HTTP ${status})`;
        $("st-upload").disabled = false;
      }
    });
  };

  $("tr-start").onclick = async () => {
    try {
      await api("/api/trace", {
        method: "POST",
        body: JSON.stringify({
          action: "start",
          frames: Number($("tr-frames").value) || 65536,
          idLow: parseId($("tr-lo").value),
          idHigh: parseId($("tr-hi").value),
          trigger: $("tr-trigger").value,
          postFrames: Number($("tr-post").value) || 0,
          learnS: Number($("tr-learn").value) || 600,
          excludeOwn: $("tr-own").checked,
        }),
      });
      toast("Recording started.", "ok");
      traceStatus();
    } catch (e) { toast(e.message, "err"); }
  };
  $("tr-stop").onclick = async () => {
    try {
      await api("/api/trace", { method: "POST", body: JSON.stringify({ action: "stop" }) });
      toast("Stopped.", "ok");
      await traceStatus();
      await traceLoad();
    } catch (e) { toast(e.message, "err"); }
  };
  $("tr-load").onclick = traceLoad;
  $("tr-ids").onclick = async () => {
    try {
      const ids = await api("/api/trace/ids");
      const tb = document.querySelector("#tr-idtable tbody");
      tb.innerHTML = "";
      for (const d of ids) {
        const span = Math.max(1, (d.lastUs - d.firstUs) / 1e6);
        /* A byte that never varied is where a change would mean something. */
        const bytes = [...Array(8).keys()]
          .map((k) => ((d.varying >> k) & 1) ? "·" : "K").join(" ");
        tb.append(el("tr", {},
          el("td", { className: "mono", textContent: `0x${d.id.toString(16).toUpperCase()}` }),
          el("td", { className: "num", textContent: d.count }),
          el("td", { className: "num", textContent: (d.count / span).toFixed(1) }),
          el("td", { className: "mono small", textContent: bytes }),
          el("td", { className: "mono small", textContent: d.last })));
      }
      if (!ids.length) toast("No frames recorded yet.", "err");
    } catch (e) { toast(e.message, "err"); }
  };
  $("tr-dl").onclick = () => { window.location = "/api/trace/dump"; };
  $("tr-writes").onchange = renderTrace;
  $("tr-changes").onchange = renderTrace;

  $("exp-run").onclick = () => {
    /* A plain navigation, so the browser's own download handling applies and
       the Content-Disposition filename is honoured. */
    const scan = $("exp-scan").checked ? 1 : 0;
    window.location = `/api/export?scan=${scan}`;
  };

  const impFile = $("imp-file");
  impFile.onchange = () => { $("imp-run").disabled = !impFile.files.length; };
  $("imp-run").onclick = async () => {
    const f = impFile.files[0];
    if (!f) return;
    if (!confirm(
        `Restore ${f.name}?\n\n`
      + "Overwrites network, MQTT, system settings, and datapoint selection. "
      + "The device will restart afterwards.")) return;

    $("imp-run").disabled = true;
    $("imp-msg").textContent = "Restoring…";
    await upload("/api/import", f, null, null, (ok, body, status) => {
      if (ok) {
        toast("Restored, restarting…", "ok");
        waitForRestart($("imp-msg"), "Restored.");
      } else {
        $("imp-msg").textContent = body.error || `Failed (HTTP ${status})`;
        toast($("imp-msg").textContent, "err");
        $("imp-run").disabled = false;
      }
    });
  };

  for (const b of document.querySelectorAll("[data-reset]")) {
    const what = b.dataset.reset;
    const labels = {
      points: "datapoint selection",
      scan: "scan results and selection",
      mqtt: "MQTT settings",
      all: "all settings except network",
    };
    b.onclick = async () => {
      if (!confirm(`Reset ${labels[what]}?`)) return;
      try {
        await api("/api/reset", { method: "POST", body: JSON.stringify({ what }) });
        toast("Reset complete.", "ok");
        if (what === "all") {
          setTimeout(() => location.reload(), 5000);
        } else {
          await loadPoints();
          await loadSystem();
          await loadMeter();
          await loadSettings();
        }
      } catch (e) { toast(e.message, "err"); }
    };
  }

  $("dbg-read").onclick = async () => {
    $("dbg-out").textContent = "…";
    try {
      const r = await api(`/api/read?ecu=${$("dbg-ecu").value}&did=${$("dbg-did").value}`);
      $("dbg-out").textContent = JSON.stringify(r.value, null, 2);
      $("dbg-value").value = JSON.stringify(r.value);
    } catch (e) {
      $("dbg-out").textContent = e.message;
    }
  };
  /* The write card has no fields of its own -- it acts on the ECU and DID
     above it. Showing the target removes the one guess that matters here:
     writing the right value to the wrong datapoint is not a typo you notice. */
  showTarget = () => {
    const did = Number($("dbg-did").value);
    const name = didNames[did];
    $("dbg-target").textContent = $("dbg-ecu").value
      ? `ECU 0x${Number($("dbg-ecu").value).toString(16).toUpperCase()}, DID ${did}`
        + (name ? ` (${name})` : "")
      : "–";
  };
  $("dbg-did").oninput = showTarget;
  $("dbg-ecu").onchange = showTarget;
  showTarget();

  $("gh-start").onclick = async () => {
    const watts = Number($("gh-watts").value);
    const minutes = Number($("gh-min").value);
    const what = watts < 0 ? `draw ${-watts} W from grid`
                           : `feed ${watts} W to grid`;
    if (!confirm(`Hold to ${what} for ${minutes} minutes?\n\n`
               + `Self-consumption control will be overridden until the timer `
               + `expires, then resume automatically.`)) return;
    try {
      await api("/api/grid", { method: "POST", body: JSON.stringify({
        ecu: Number($("gh-ecu").value), watts, seconds: minutes * 60 }) });
      toast("Hold started.", "ok");
    } catch (e) { toast(e.message, "err"); }
  };
  $("sh-set").onclick = async () => {
    const mode = $("sh-mode").value;
    const minutes = Number($("sh-min").value);
    if (mode !== "normal"
        && !confirm(`Set storage mode to "${mode}" for ${minutes} minutes?\n\n`
                  + `System regulation will be overridden until the timer `
                  + `expires, then resume automatically.`)) return;
    try {
      await api("/api/grid", { method: "POST", body: JSON.stringify({
        ecu: Number($("gh-ecu").value), storage: mode, seconds: minutes * 60 }) });
      toast("Applied.", "ok");
    } catch (e) { toast(e.message, "err"); }
  };

  $("gh-stop").onclick = async () => {
    try {
      await api("/api/grid", { method: "POST", body: JSON.stringify({ stop: true }) });
      toast("Stopped.", "ok");
    } catch (e) { toast(e.message, "err"); }
  };
  $("gh-charge-start").onclick = async () => {
    const charge = Math.abs(Number($("gh-charge").value));
    const minutes = Number($("gh-min").value);
    if (!confirm(`Charge battery at ${charge} W for ${minutes} minutes?\n\n`
               + `Grid setpoint will be adjusted dynamically (max 6000 W import). `
               + `Normal regulation resumes when the timer expires.`)) return;
    try {
      await api("/api/grid", { method: "POST", body: JSON.stringify({
        ecu: Number($("gh-ecu").value), charge, seconds: minutes * 60 }) });
      toast("Charging started.", "ok");
    } catch (e) { toast(e.message, "err"); }
  };

  $("dbg-write").onclick = async () => {
    let value;
    try { value = JSON.parse($("dbg-value").value); }
    catch { return toast("Value is not valid JSON.", "err"); }
    const force = $("dbg-force").checked;
    if (!confirm(`Write DID ${$("dbg-did").value} = ${$("dbg-value").value}?`
                 + (force ? "\n\nDatabase write protection will be bypassed."
                          : ""))) return;
    try {
      await api("/api/write", {
        method: "POST",
        body: JSON.stringify({ ecu: Number($("dbg-ecu").value),
                               did: Number($("dbg-did").value), value, force }),
      });
      toast("Written.", "ok");
    } catch (e) { toast(e.message, "err"); }
  };

  loadNames().then(loadPoints).then(loadSystem).then(loadPlant).then(loadMeter).then(loadCollect);
  loadCrash();
  loadSysinfo();
  initUpdate();
  loadSettings().catch(() => {});
}

/* ------------------------------------------------------------------ */

/* Read once per page load, not per poll: it only changes across a reboot,
   and a reboot reloads the page anyway. */
async function loadCrash() {
  let c;
  try { c = await api("/api/crash"); } catch { return; }
  $("s-reset").textContent = c.reason || "–";
  const box = $("crash-box");
  if (!c.dump) { box.hidden = true; return; }
  box.hidden = false;
  const d = c.dump;
  $("crash-info").innerHTML = "";
  const line = (k, v) => el("div", {}, el("span", { className: "muted",
                             textContent: k + ": " }), el("span", { textContent: v }));
  $("crash-info").append(
    line("Task", d.task),
    line("Program Counter", d.pc),
    line("Cause", `${d.cause}, Address ${d.vaddr}`),
    line("Build", d.elfSha),
    line("Backtrace", (d.bt || []).join(" ") + (d.corrupted ? "  (incomplete)" : "")));

  /* The report survives restarts and updates until someone deletes it. One
     from another build is not "the last session", and saying so sent the
     search in the wrong direction after an update. */
  let sha = "";
  try { sha = (await api("/api/status")).elfSha || ""; } catch { /* keep the default */ }
  const n = Math.min(sha.length, (d.elfSha || "").length);
  if (n >= 6 && sha.slice(0, n) !== d.elfSha.slice(0, n)) {
    $("crash-title").textContent = "Older crash report from a previous firmware "
      + "— the running version did not crash.";
  }
}

/* ------------------------------------------------------------------ */
/* Update in three steps: backup, choose, install. The device enforces the
   first one itself (409 without a recent backup); the page only mirrors what
   /api/update reports, so a reload in the middle loses nothing. */
function initUpdate() {
  let src = null;          /* { kind: "net", channel, version } | { kind: "file", file } */
  let backupOk = false, running = false;
  const kib = (n) => `${Math.round(n / 1024)} KiB`;

  const paint = (u) => {
    if (u) {
      backupOk = u.backupAgeS >= 0 && u.backupAgeS < u.backupValidS;
      $("up-current").textContent = `Installed: ${u.current}.`;
    }
    $("up-s1").classList.toggle("done", backupOk);
    $("up-bk-state").textContent = backupOk ? "" : "— not done yet";
    $("up-s2").classList.toggle("locked", !backupOk || running);
    $("up-s2").classList.toggle("done", backupOk && !!src);
    $("up-s3").classList.toggle("locked", !backupOk || !src);
    $("up-run").disabled = !backupOk || !src || running;
  };
  const load = async () => {
    try { const u = await api("/api/update"); paint(u); return u; } catch { return null; }
  };

  $("up-backup").onclick = () => {
    window.location = "/api/export?scan=1";
    /* The download is the browser's business; the device says when it went
       out in full. */
    let tries = 0;
    const wait = async () => {
      await load();
      if (!backupOk && ++tries < 40) setTimeout(wait, 1500);
    };
    setTimeout(wait, 1500);
  };

  $("up-check").onclick = async () => {
    const channel = $("up-channel").value;
    const out = $("up-choice");
    $("up-check").disabled = true;
    out.textContent = "Checking update server …";
    try {
      await api(`/api/update/check?channel=${channel}`, { method: "POST" });
      let u;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        u = await api("/api/update");
        if (u.state !== "checking") break;
      }
      if (u.state === "failed") throw new Error(u.error);
      if (u.state === "checking") throw new Error("no response from update server");
      const a = u.available;
      src = { kind: "net", channel, version: a.version };
      $("up-file").value = "";
      out.textContent = a.version === u.current
        ? `Version ${a.version} is already installed. Reinstall is possible.`
        : `Available: ${a.version} (${kib(a.size)}), installed: ${u.current}.`;
    } catch (e) {
      src = null;
      out.textContent = `Check failed: ${e.message}`;
    }
    $("up-check").disabled = false;
    if (!await load()) paint();
  };

  $("up-file").onchange = () => {
    const f = $("up-file").files[0];
    src = f ? { kind: "file", file: f } : null;
    $("up-choice").textContent = f ? `File: ${f.name} (${kib(f.size)})` : "";
    paint();
  };

  const bar = $("up-bar"), msg = $("up-msg");
  const failed = (text) => {
    running = false;
    msg.textContent = text;
    toast(text, "err");
    load();
  };
  const finished = (kept, keepFailed) => {
    bar.style.width = "100%";
    const note = keepFailed
      ? `Installed, but ${keepFailed} file(s) could not be preserved — `
        + "restore your backup after reboot."
      : "Installed.";
    waitForRestart(msg, note, true);
  };

  /* The device downloads; the page watches. The device restarts on its own
     at the end, so a status request that fails after "installing" is the
     expected ending and not an error. */
  const watchOnline = async () => {
    let seenInstall = false, misses = 0;
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      let u;
      try {
        u = await api("/api/update");
        misses = 0;
      } catch {
        if (seenInstall || ++misses > 8) return finished(0, 0);
        continue;
      }
      if (u.state === "failed") return failed(u.error);
      if (u.state === "done") return finished(u.kept, u.keepFailed);
      if (u.state === "installing") {
        seenInstall = true;
        bar.style.width = "100%";
        msg.textContent = "Downloaded and verified. Writing flash now, do not power off.";
      } else if (u.total) {
        bar.style.width = `${(100 * u.received) / u.total}%`;
        msg.textContent = `Downloading ${u.version || "update"}: `
                        + `${kib(u.received)} of ${kib(u.total)}`;
      } else {
        msg.textContent = "Connecting to update server …";
      }
    }
  };

  const sendFile = (file) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/update");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      bar.style.width = `${(100 * e.loaded) / e.total}%`;
      msg.textContent = e.loaded < e.total
        ? `${kib(e.loaded)} of ${kib(e.total)}`
        : "Uploaded. Verifying and flashing now, do not power off.";
    };
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) finished(body.kept, body.keepFailed);
      else failed(body.error || `Failed (HTTP ${xhr.status})`);
    };
    xhr.onerror = async () => {
      const u = await load();
      if (!u || u.state === "done" || u.state === "installing") finished(u?.kept, u?.keepFailed);
      else failed(u.error || "Connection lost during upload. Nothing was modified.");
    };
    xhr.send(file);
  };

  $("up-run").onclick = async () => {
    if (!src || running) return;
    const what = src.kind === "net" ? `Online version ${src.version}` : src.file.name;
    if (!confirm(`Install ${what}?\n\nThis takes two to three minutes. `
               + "Do not power off during the update.")) return;
    running = true;
    paint();
    $("up-progress").hidden = false;
    bar.style.width = "0";
    msg.textContent = "Starting …";
    if (src.kind === "file") return sendFile(src.file);
    try {
      await api(`/api/update/online?channel=${src.channel}`, { method: "POST" });
      watchOnline();
    } catch (e) {
      failed(e.message);
    }
  };

  load();
}

/* ------------------------------------------------------------------ */
/* Plant: what is behind the bus, and a picture of it                  */
/*
 * The scan says which controllers exist and which datapoints each of them
 * answers; it does not say which parts are fitted. A heat pump answers the
 * buffer-tank sensors whether or not there is a buffer, with SensorStatus
 * "not_available" and -3276.8 as the value. So a one-time probe reads the
 * datapoints that tell installations apart (sensor status, configuration),
 * the device stores the raw answers (/api/plant), and the rules that turn
 * them into a profile and a drawing live here, where they can be improved
 * without a firmware update. The bus carries no model name: DID 377 and
 * 2829 are the serial number, so the model is a table keyed by its first
 * seven digits (the Viessmann material number) with the nominal capacity
 * from DID 2342 as the fallback.
 */

let plant = {};            /* the stored probe: {at, roles, reads} */
let plantProfile = null;
let plantBusy = false;
let plantGen = 0;
let plantRunning = false;
const plantLive = {};      /* slot id -> last value shown */

const plantSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Material-number prefix (first seven digits of the serial) -> what it is.
   The bus never says; the numbers appear in Viessmann's spare-part lists
   next to the type designation, which is where these come from. An unknown
   prefix falls back to "Vitocal, n kW" from the nominal capacity. */
const MODEL_TABLE = {
  "7994220": { family: "Vitocal 252-A", unit: "Indoor Unit AWOT-E-AC 251.A16" },
  "7994308": { family: "Vitocal 25x-A", unit: "Outdoor Unit A06, 230 V" },
  /* lingej, open3e-esp32 discussion #22 */
  "7974983": { family: "Vitocal 150-A", unit: "Indoor Unit AWMIW.A1.19" },
  "7988252": { family: "Vitocal 150-A", unit: "Outdoor Unit AWMOF-151.A1.13, 400 V" },
  /* Dreman65, open3e-esp32 discussion #23 */
  "7956286": { family: "Vitodens 300-W", unit: "B3HG" },
  /* Friedhofsblond, open3e-esp32 discussion #23 */
  "7946873": { family: "Vitodens 333-F" },
};

/* Datapoints the probe reads, by controller role. Only those the scan lists
   for that controller are requested, so a missing part costs no round trip. */
const PLANT_PROBE = [
  /* indoor: hydraulics, tanks, circuits, electric heater, identification */
  ...[274, 268, 269, 271, 3232, 3233, 3234, 277, 278, 279, 281, 3016, 3017, 3018,
      284, 286, 288, 290, 1415, 1416, 1417, 1418, 933, 934, 935, 936, 627, 628, 629, 630,
      318, 376, 1043, 273, 275, 381, 386, 491, 1044,
      2574, 2340, 2352, 2487, 2342, 2611, 2498, 2850, 2486, 2494,
      952, 1549, 1238, 1660, 377, 2623].map((did) => ({ role: "indoor", did })),
  /* outdoor: refrigerant circuit */
  ...[2346, 2569, 2568, 2570, 2342, 321, 322, 324, 325, 1772, 2334, 2333, 320, 355,
      388, 389, 390, 391, 1773, 1775, 1776, 374, 2884, 2885, 377]
      .map((did) => ({ role: "outdoor", did })),
];

/* Which controller plays which part. The outdoor unit is whoever reports the
   compressor; on a split system that is the VCMU, on a monoblock the master
   itself. The indoor master is the HPMU (heat pump) or HMU (boiler); without
   a compressor anywhere there is no heat pump to draw. */
function plantRoles() {
  const roles = {};
  const hasDid = (d, did) => d.dids.some((x) => x[0] === did);
  const devs = system.devices || [];
  /* Backend gateways and the room-control unit answer for every datapoint
     the database knows, with zeroes -- 1564 of them on a Vitodens 300-W
     (discussion #23). Taking one for the outdoor unit turned a gas boiler
     into a heat pump with a refrigerant circuit full of zeroes. */
  const real = (d) => !/GATEWAY|SMARTROOM|HMI/.test(d.prop || "") && d.dids.length < 1000;
  roles.outdoor = devs.find((d) => d.prop === "VCMU" && hasDid(d, 2346))
               || devs.find((d) => real(d) && (hasDid(d, 2346) || hasDid(d, 2569)));
  roles.indoor = devs.find((d) => d.prop === "HPMUMASTER")
              || devs.find((d) => d.prop === "HMUMASTER")
              || devs.find((d) => hasDid(d, 268) && hasDid(d, 271));
  roles.burner = devs.find((d) => d.prop === "BCU");
  roles.heater = devs.find((d) => d.prop === "EHCU");
  roles.battery = devs.find((d) => d.prop === "EMCUMASTER" || d.prop === "EMCUSLAVE");
  return roles;
}

function plantHas(roles, role, did) {
  const d = roles[role];
  return !!d && d.dids.some((x) => x[0] === did);
}
function plantVal(role, did) {
  const v = plant.reads ? plant.reads[`${role}:${did}`] : undefined;
  return (v && typeof v === "object" && "error" in v) ? undefined : v;
}
/* A sensor that is wired answers status 0; "not_available" (4) is the
   controller's own way of saying the terminal is empty. A datapoint without
   a status field counts as fitted when it answered at all. */
function plantFitted(role, did) {
  const v = plantVal(role, did);
  if (v === undefined) return false;
  if (v && typeof v === "object" && v.SensorStatus) return v.SensorStatus.ID === 0;
  return true;
}

function plantModel(roles) {
  const pin = String(plantVal("indoor", 377) || "").slice(0, 7);
  const pout = String(plantVal("outdoor", 377) || "").slice(0, 7);
  const kw = plantVal("indoor", 2342) || plantVal("outdoor", 2342);
  const i = MODEL_TABLE[pin];
  const o = MODEL_TABLE[pout];
  /* The indoor unit names the family (252-A has the tank built in, 250-A
     not); the outdoor unit names the size. */
  let name = (i && i.family) || (o && o.family) || (roles.outdoor ? "Vitocal" : "Heat Generator");
  if (!i && kw) name += `, ${fmtDe(kw / 1000, 0)} kW`;
  const parts = [i && i.unit, o && o.unit].filter(Boolean);
  if (parts.length) name += ` (${parts.join("; ")})`;
  return name;
}

function fmtDe(v, digits) {
  return Number(v).toFixed(digits);
}

function derivePlant() {
  const roles = plantRoles();
  if (!roles.indoor && !roles.outdoor) return null;
  const has = (role, did) => plantHas(roles, role, did);
  const fitted = (role, did) => plantFitted(role, did);
  const probed = !!plant.reads;

  /* DID 1238 AvailableActorSensorComponents: a count, then that many
     little-endian 16-bit datapoint numbers, one per actuator the controller
     drives: pump, diverter valve, fans, expansion valves, circulation pump,
     crankcase heater, mixer pumps and valves. Confirmed on a 252-A and a
     150-A, where every entry matched a datapoint the scan had found. */
  const actors = [];
  const raw1238 = plantVal("indoor", 1238);
  if (typeof raw1238 === "string" && raw1238.length >= 2) {
    const n = parseInt(raw1238.slice(0, 2), 16);
    for (let i = 0; i < n && 6 + 4 * i <= raw1238.length; i++) {
      const lo = parseInt(raw1238.slice(2 + 4 * i, 4 + 4 * i), 16);
      const hi = parseInt(raw1238.slice(4 + 4 * i, 6 + 4 * i), 16);
      const did = lo + 256 * hi;
      if (did) actors.push(did);
    }
  }

  /* DID 1043 is in the scan of every Vitodens, sensor or not. A 200-W
     without one answers {Actual: 0, Temperature: 0, Unknown: "04"} with the
     pump running, a 333-F with one "00" in the last byte: the same 4 that
     SensorStatus uses for "not available" (M12-art12, discussion #22). A
     probe from before 1043 was read says nothing, and the sensor stays. */
  const allengra = plantVal("indoor", 1043);
  const allengraMissing = !!allengra && typeof allengra === "object"
    && allengra.Actual === 0 && allengra.Temperature === 0
    && parseInt(allengra.Unknown, 16) === 4;

  const circuits = [];
  for (let i = 0; i < 4; i++) {
    const flowDid = 284 + 2 * i;
    const op = plantVal("indoor", 1415 + i);
    const prop = plantVal("indoor", 933 + i);
    /* A Vitodens 343-F reports "Heating" for circuits it does not have,
       with a state outside the table (255) and no sensor (discussion #23). */
    const on = fitted("indoor", flowDid)
               || (op && op.Mode && op.Mode.ID !== 0 && !(op.State && op.State.ID === 255));
    if (on) {
      const name = plantVal("indoor", 627 + i);
      circuits.push({
        n: i + 1, flowDid,
        name: typeof name === "string" ? name.trim() : "",
        type: prop && prop.MixerCircuitType ? prop.MixerCircuitType.Text : "",
        mode: op && op.Mode ? op.Mode.Text : "",
        /* Its own pump (401..404) means a separating buffer or a mixed
           circuit; the mixing valve (475..478) says which. Both from 1238. */
        pump: actors.includes(401 + i),
        mixer: actors.includes(475 + i),
      });
    }
  }
  const heaterPower = plantVal("indoor", 2574);
  const fan2 = plantVal("outdoor", 1776);
  const dhwLayers = [3234, 3233, 3232].filter((d) => fitted("indoor", d));
  const boiler = !roles.outdoor && !!roles.indoor
                 && (has("indoor", 526) || has("indoor", 331) || has("indoor", 365));
  return {
    roles, probed,
    model: plantModel(roles).replace(/^Heat Generator/, boiler ? "Gas Condensing Boiler" : "Heat Generator"),
    nominalW: plantVal("indoor", 2342) || plantVal("outdoor", 2342) || 0,
    serialIndoor: plantVal("indoor", 377) || "",
    serialOutdoor: plantVal("outdoor", 377) || "",
    outdoor: !!roles.outdoor,
    drawable: !!roles.outdoor || boiler,
    fans: (has("outdoor", 1775) ? 1 : 0) + (has("outdoor", 1776) && fan2 !== 255 && fan2 !== undefined ? 1 : 0),
    eev: [388, 390].filter((d) => has("outdoor", d)).length,
    fourWay: has("outdoor", 1773),
    compressorRps: has("outdoor", 2569),
    suction: has("outdoor", 321) && has("outdoor", 322),
    discharge: has("outdoor", 324) && has("outdoor", 325),
    oil: has("outdoor", 1772),
    evaporator: has("outdoor", 2334),
    heatPower: has("indoor", 2494),
    elPower: has("indoor", 2486),
    /* Efficiency: the controller's own figures, heat and electricity of the
       refrigerant circuit for the moment, its seasonal factor for the year. */
    cop: has("indoor", 2494) && has("indoor", 2486),
    jaz: has("indoor", 2625),
    /* Cooling has its own seasonal factor; shown only where the unit has
       cooled this year, which the probe tells (homesteffen, discussion #30). */
    jazCool: has("indoor", 2623) && ((plantVal("indoor", 2623) || {}).CurrentYear || 0) > 0,
    /* A gas boiler counts its consumption in m³, heating and hot water apart. */
    gas: has("indoor", 544),
    gasDhw: has("indoor", 545),
    /* The burner's efficiency, worked out by the gateway from 1190, 1043, 268
       and 386 (derived.c): needs the flow sensor, a Vitodens 3xx (Dreman65,
       discussion #30). */
    efficiency: boiler && has("indoor", 1190) && has("indoor", 386) && has("indoor", 268)
      && !has("indoor", 376) && has("indoor", 1043) && !allengraMissing,
    dhw: fitted("indoor", 271) || dhwLayers.length > 0,
    dhwDid: fitted("indoor", 271) ? 271 : (dhwLayers[0] || 271),
    buffer: [281, 279, 277, 3016, 3017, 3018].filter((d) => fitted("indoor", d)),
    circuits,
    heater: !!roles.heater || (heaterPower && heaterPower.Power > 0),
    heaterW: heaterPower ? heaterPower.Power : 0,
    solar: fitted("indoor", 273) || fitted("indoor", 275),
    /* A heat pump reports its flow on 376. A gas boiler has no such
       datapoint and measures with the Allengra sensor on 1043 instead
       (Vitodens 333-F, discussion #23). */
    flowSensor: fitted("indoor", 376) || (!has("indoor", 376) && has("indoor", 1043) && !allengraMissing),
    flowDid: has("indoor", 376) ? 376 : 1043,
    /* A boiler's return temperature comes from the same sensor. */
    returnSensor: has("indoor", 376) || !allengraMissing,
    modulation: has("indoor", 526),
    /* A burner instead of a compressor: no outdoor unit, and the master
       knows modulation, flue gas or flame statistics. */
    boiler,
    flue: has("indoor", 331),
    /* 374 is the measured speed, 373 the target. The burner control unit
       has both; the master only knows 373, and that stayed 0 on a running
       Vitodens 333-F (discussion #23). */
    burnerFan: has("burner", 374) || has("burner", 373) || has("indoor", 373),
    burnerFanRole: has("burner", 374) || has("burner", 373) ? "burner" : "indoor",
    burnerFanDid: has("burner", 374) ? 374 : 373,
    burnerStarts: has("indoor", 365),
    burnerHours: has("indoor", 1346),
    dampedOutside: has("indoor", 2457),
    pressure: fitted("indoor", 318),
    pump: has("indoor", 381),
    actors,
    circulation: actors.includes(491),
    diverter: actors.includes(1842) ? 1842 : (has("indoor", 386) ? 386 : 0),
    refrigerant: plantVal("outdoor", 2568),
    matrix: {
      952: plantVal("indoor", 952), 1549: plantVal("indoor", 1549),
      1238: plantVal("indoor", 1238), 1660: plantVal("indoor", 1660),
    },
  };
}

async function loadPlant() {
  plant = await api("/api/plant").catch(() => ({}));
  if (!plant || typeof plant !== "object") plant = {};
  renderPlant();
}

async function probePlant() {
  if (plantBusy) return;
  const roles = plantRoles();
  if (!roles.indoor && !roles.outdoor) {
    $("plant-msg").textContent = "No heat generator in scan. Run a scan under System first.";
    return;
  }
  plantBusy = true;
  $("plant-probe").disabled = true;
  const list = PLANT_PROBE.filter((p) => plantHas(roles, p.role, p.did));
  const reads = {};
  try {
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      $("plant-msg").textContent = `Probing… ${i + 1}/${list.length} (DID ${p.did})`;
      try {
        const r = await api(`/api/read?ecu=${roles[p.role].addr}&did=${p.did}`);
        reads[`${p.role}:${p.did}`] = r.value;
      } catch (e) {
        reads[`${p.role}:${p.did}`] = { error: e.message };
      }
      /* Leave the bus and the HTTP server a gap for the status poll. */
      await plantSleep(120);
    }
    plant = {
      at: new Date().toISOString(),
      roles: Object.fromEntries(Object.entries(roles).filter(([, d]) => d).map(([k, d]) => [k, d.addrHex])),
      reads,
    };
    await api("/api/plant", { method: "PUT", body: JSON.stringify(plant) });
    $("plant-msg").textContent = `Probed: ${list.length} datapoints.`;
  } catch (e) {
    $("plant-msg").textContent = `Probe failed: ${e.message}`;
  } finally {
    plantBusy = false;
    $("plant-probe").disabled = false;
  }
  renderPlant();
}

/* ---- the drawing ---- */

const SVG_NS = "http://www.w3.org/2000/svg";
function sv(tag, attrs = {}, ...kids) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
}
function svText(x, y, text, cls = "val", anchor = "middle") {
  return sv("text", { x, y, class: cls, "text-anchor": anchor }, text);
}
/* A round sensor mark: thermometer (tick) or gauge (needle). */
function svSensor(x, y, gauge) {
  return sv("g", { class: "sym" },
    sv("circle", { cx: x, cy: y, r: 9, fill: "#0b1020" }),
    gauge ? sv("line", { x1: x, y1: y, x2: x + 5, y2: y - 5 })
          : sv("line", { x1: x, y1: y - 5, x2: x, y2: y + 5 }));
}
function svPipe(d, cls) {
  return sv("path", { d, class: `pipe ${cls}` });
}
/* Heat exchanger: a box with fins. */
function svHx(x, y, w, h) {
  const g = sv("g", { class: "sym" }, sv("rect", { x, y, width: w, height: h, rx: 3, fill: "#0b1020" }));
  for (let yy = y + 8; yy < y + h - 4; yy += 8) {
    g.append(sv("line", { x1: x + 4, y1: yy, x2: x + w - 4, y2: yy }));
  }
  return g;
}
function svValve(x, y) {   /* bow tie */
  return sv("path", { class: "sym", d: `M${x - 12},${y - 8} L${x + 12},${y + 8} L${x + 12},${y - 8} L${x - 12},${y + 8} Z`, fill: "#0b1020" });
}
function svFourWay(x, y) {
  return sv("g", { class: "sym" },
    sv("rect", { x: x - 11, y: y - 11, width: 22, height: 22, fill: "#0b1020", transform: `rotate(45 ${x} ${y})` }),
    sv("line", { x1: x - 6, y1: y - 6, x2: x + 6, y2: y + 6 }),
    sv("line", { x1: x - 6, y1: y + 6, x2: x + 6, y2: y - 6 }));
}
function svPump(x, y, angle = 0) {   /* the triangle points the way it pumps */
  return sv("g", { class: "sym" },
    sv("circle", { cx: x, cy: y, r: 12, fill: "#0b1020" }),
    sv("path", { d: `M${x - 5},${y - 7} L${x + 8},${y} L${x - 5},${y + 7} Z`, fill: "#e6edf3",
                 transform: `rotate(${angle} ${x} ${y})` }));
}
function svFan(x, y) {
  const g = sv("g", { class: "sym" }, sv("circle", { cx: x, cy: y, r: 14, fill: "#0b1020" }));
  for (let a = 0; a < 360; a += 120) {
    g.append(sv("path", { d: `M${x},${y} q 10,-12 2,-13 q -8,2 -2,13 Z`, fill: "#e6edf3", transform: `rotate(${a} ${x} ${y})` }));
  }
  return g;
}
function svTank(x, y, w, h) {
  return sv("g", { class: "sym" },
    sv("rect", { x, y, width: w, height: h, rx: 8, fill: "#0b1020" }),
    sv("path", { d: `M${x + 4},${y + h * 0.55} q 6,-5 12,0 t 12,0 t 12,0` }));
}
function svHeater(x, y) {
  return sv("path", { class: "sym", d: `M${x - 8},${y + 14} V${y - 6} q 0,-8 8,-8 q 8,0 8,8 V${y + 14} M${x},${y + 14} V${y - 2}` });
}
function svRadiator(x, y) {
  const fins = [-8, 0, 8].map((dx) => `M${x + dx},${y - 30} V${y + 30}`).join(" ");
  return sv("g", { class: "sym" },
    sv("rect", { x: x - 16, y: y - 36, width: 32, height: 72, rx: 4, fill: "#0b1020" }),
    sv("path", { d: fins }));
}
function svFlame(x, y) {
  return sv("path", { class: "sym flame",
    d: `M${x},${y - 34} c 14,14 22,24 22,38 a 22,22 0 0 1 -44,0 c 0,-10 6,-16 10,-24 c 2,8 6,10 8,10 c 2,-8 0,-16 4,-24 Z` });
}
function svCompressor(x, y) {
  return sv("g", { class: "sym" },
    sv("circle", { cx: x, cy: y, r: 24, fill: "#0b1020" }),
    sv("path", { d: `M${x - 10},${y - 14} A 20 20 0 0 1 ${x + 10},${y + 14} Z`, fill: "#e6edf3" }));
}

/* Each value in the picture: where it comes from and how it is shown. `part`
   ties it to a component the profile may switch off. */
function plantSlots(p) {
  const S = [];
  const add = (id, role, did, o = {}) => S.push({ id, role, did, ...o });
  add("outside", "indoor", 274, { f: "Actual", unit: "°C", part: "outside" });
  add("boutside", "indoor", 274, { f: "Actual", unit: "°C", part: "boutside" });
  add("fan1", "outdoor", 1775, { unit: "%", part: "fan1" });
  add("fan2", "outdoor", 1776, { unit: "%", part: "fan2" });
  add("evap", "outdoor", 2334, { f: "Actual", unit: "°C", part: "evapT" });
  add("eev", "outdoor", 388, { unit: "%", part: "eev" });
  add("fourway", "outdoor", 1773, { unit: "", part: "fourway" });
  add("comp", "outdoor", 2346, { unit: "%", part: "comp" });
  add("comprps", "outdoor", 2569, { unit: "rps", part: "comprps" });
  add("suctT", "outdoor", 321, { f: "Actual", unit: "°C", part: "suction" });
  add("suctP", "outdoor", 322, { f: "Actual", unit: "bar", part: "suction", d: 2 });
  add("dischT", "outdoor", 324, { f: "Actual", unit: "°C", part: "discharge" });
  add("dischP", "outdoor", 325, { f: "Actual", unit: "bar", part: "discharge", d: 2 });
  add("oil", "outdoor", 1772, { f: "Actual", unit: "°C", part: "oil" });
  add("heatkw", "indoor", 2494, { unit: "kW", scale: 0.001, part: "heatkw" });
  add("elw", "indoor", 2486, { unit: "W", d: 0, part: "elw" });
  /* Two datapoints make one value: `did2` with its field `f2`, combined by
     `op` -- for the COP the same two values as Wärme and elektrisch. */
  add("cop", "indoor", 2494, { did2: 2486, op: "div", unit: "", d: 1, part: "cop" });
  add("jaz", "indoor", 2625, { f: "CurrentYear", unit: "", d: 1, part: "jaz" });
  add("jazc", "indoor", 2623, { f: "CurrentYear", unit: "", d: 1, part: "jazc" });
  /* Worked out by the gateway, not read (`derived`); did is the datapoint
     it depends on. */
  add("eff", "indoor", 1190, { derived: "efficiency", unit: "%", d: 0, part: "eff" });
  if (p.gasDhw) add("gas", "indoor", 544, { f: "Today", did2: 545, f2: "Today", op: "add", unit: "m³", d: 1, part: "gas" });
  else add("gas", "indoor", 544, { f: "Today", unit: "m³", d: 1, part: "gas" });
  /* A boiler has no return sensor of its own; the flow meter measures the
     temperature of the water passing through it, which is the return. */
  if (p.boiler && p.flowDid === 1043) add("ret", "indoor", 1043, { f: "Temperature", unit: "°C", part: "bret" });
  else add("ret", "indoor", 269, { f: "Actual", unit: "°C", part: p.boiler ? "bret" : "water" });
  add("mod", "indoor", 526, { unit: "%", d: 0, part: "bmod" });
  add("flue", "indoor", 331, { f: "Actual", unit: "°C", part: "flue" });
  add("bfan", p.burnerFanRole, p.burnerFanDid || 373, { unit: "rpm", d: 0, part: "bfan" });
  add("starts", "indoor", 365, { f: "BurnerStarts", unit: "", d: 0, part: "starts" });
  add("hours", "indoor", 1346, { f: "BurnerHours", unit: "h", d: 0, part: "hours" });
  add("damped", "indoor", 2457, { f: "DampedActual", unit: "°C", part: "damped" });
  add("solroof", "indoor", 273, { f: "Actual", unit: "°C", part: "solar" });
  add("solbot", "indoor", 275, { f: "Actual", unit: "°C", part: "solar" });
  add("flow", "indoor", 268, { f: "Actual", unit: "°C", part: "water" });
  add("pump", "indoor", 381, { f: "Actual", unit: "%", d: 0, part: "pump" });
  add("press", "indoor", 318, { f: "Actual", unit: "bar", part: "press" });
  add("massflow", "indoor", p.flowDid, { f: "Actual", unit: "l/h", d: 0, part: "massflow" });
  add("dhw", "indoor", p.dhwDid, { f: "Actual", unit: "°C", part: "dhw" });
  add("heater", "indoor", 2487, { unit: "W", d: 0, part: "heater" });
  add("circ", "indoor", 491, { f: "State", unit: "", part: "circ", map: { 0: "off", 1: "on" } });
  if (p.diverter && p.boiler) {
    /* Three positions, not a percentage (Vitodens 300-W). */
    add("divert", "indoor", p.diverter, { unit: "", part: "divert",
                                           map: { 0: "Heating", 1: "Middle", 2: "DHW" } });
  } else if (p.diverter) {
    add("divert", "indoor", p.diverter, { f: p.diverter === 1842 ? "CurrentPosition" : undefined, unit: "%", part: "divert" });
  }
  if (p.buffer.length) add("buf", "indoor", p.buffer[0], { f: "Actual", unit: "°C", part: "buffer" });
  for (const c of p.circuits) add(`hk${c.n}`, "indoor", c.flowDid, { f: "Actual", unit: "°C", part: `hk${c.n}` });
  return S;
}

function plantParts(p) {
  return {
    outside: !p.boiler, boutside: p.boiler,
    refrig: !p.boiler, cond: !p.boiler, boiler: p.boiler,
    bmod: p.boiler && p.modulation, flue: p.boiler && p.flue,
    bfan: p.boiler && p.burnerFan, starts: p.boiler && p.burnerStarts,
    hours: p.boiler && p.burnerHours, damped: p.boiler && p.dampedOutside,
    solar: p.boiler && p.solar,
    fan1: p.fans >= 1, fan2: p.fans >= 2, evap: !p.boiler, evapT: p.evaporator, eev: p.eev > 0,
    fourway: p.fourWay, comp: !p.boiler, comprps: p.compressorRps, suction: p.suction,
    discharge: p.discharge, oil: p.oil, heatkw: p.heatPower, elw: p.elPower,
    cop: !p.boiler && p.cop, jaz: !p.boiler && p.jaz, jazc: !p.boiler && p.jazCool, gas: p.boiler && p.gas, eff: p.boiler && p.efficiency,
    water: true, bret: p.boiler && p.returnSensor, pump: p.pump, press: p.pressure, massflow: p.flowSensor,
    dhw: p.dhw, heater: p.heater, buffer: p.buffer.length > 0,
    circ: p.circulation, divert: !!p.diverter,
    hk1: p.circuits.some((c) => c.n === 1), hk2: p.circuits.some((c) => c.n === 2),
    hk3: p.circuits.some((c) => c.n === 3), hk4: p.circuits.some((c) => c.n === 4),
  };
}

/* A gas boiler: the burner's values inside the casing, the sensors where
   they sit in the unit -- flow and pressure at the outlet before the
   diverter valve, flow meter, return and pump in the return (Dreman65,
   discussion #23). */
function buildBoilerSvg(p) {
  const svg = sv("svg", { viewBox: "0 0 1000 420", role: "img", "aria-label": "Plant Diagram" });
  const g = (part, ...kids) => { const n = sv("g", { "data-part": part }, ...kids); svg.append(n); return n; };
  const V = (id, x, y, anchor = "middle") => { const t = svText(x, y, "–", "val", anchor); t.id = `pv-${id}`; return t; };
  const L = (x, y, text, anchor = "middle") => svText(x, y, text, "lbl", anchor);

  /* The diverter valve sends the one pump's water either through the
     radiators or through the tank; each way is its own piece of pipe, so
     only the one in use moves. */
  const leg = (d, cls, which) => {
    const n = svPipe(d, cls);
    n.dataset.leg = which;
    n.classList.add(`leg-${which}`);   /* the firmware stops a way by this class */
    return n;
  };
  svg.append(svPipe("M440,280 H650", "flow"));
  svg.append(leg("M650,280 H940", "flow", "hk"));
  svg.append(leg("M940,280 V130 H775", "ret", "hk"));
  svg.append(svPipe("M775,130 H440", "ret"));
  svg.append(svRadiator(940, 205));

  g("boutside", svSensor(90, 150, false), V("boutside", 90, 130), L(90, 176, "Outside"));
  g("damped", V("damped", 90, 220), L(90, 236, "damped"));
  g("boiler",
    sv("rect", { class: "sym", x: 180, y: 90, width: 260, height: 240, rx: 8, fill: "#0b1020" }),
    L(310, 80, "Condensing Boiler"), svFlame(250, 270));
  g("bmod", V("mod", 250, 150), L(250, 166, "Modulation"));
  g("gas", V("gas", 250, 205), L(250, 219, p.gasDhw ? "Gas today, Heat + DHW" : "Gas today, Heating"));
  g("eff", V("eff", 310, 355), L(310, 369, "Efficiency"));
  g("flue", V("flue", 370, 135), L(370, 151, "Flue"));
  g("bfan", V("bfan", 370, 190), L(370, 206, "Fan"));
  g("starts", V("starts", 370, 245), L(370, 261, "Burner Starts"));
  g("hours", V("hours", 370, 300), L(370, 316, "Burner Hours"));

  /* return, in the direction of flow: pump, return sensor, flow meter */
  g("pump", svPump(650, 130, 180), V("pump", 650, 110), L(650, 160, "Pump"));
  g("bret", svSensor(570, 130, false), V("ret", 570, 110), L(570, 160, "Return"));
  g("water", svSensor(490, 280, false), V("flow", 490, 310), L(490, 324, "Flow"));
  g("massflow", svSensor(495, 130, true), V("massflow", 495, 110), L(495, 160, "Flow Rate"));
  g("press", svSensor(560, 280, true), V("press", 560, 310), L(560, 324, "Pressure"));
  g("divert", svValve(650, 280), V("divert", 650, 310), L(650, 324, "Diverter"));
  g("dhw",
    leg("M650,270 V225 H718", "flow", "dhw"),
    leg("M756,225 H775 V132", "ret", "dhw"),
    svTank(720, 197, 34, 56), V("dhw", 737, 192), L(737, 268, "Hot Water"));
  /* Solar heat goes into the bottom of the same tank. */
  g("solar",
    sv("path", { class: "sym", style: "stroke:#facc15",
                 d: "M800,200 L818,162 L868,162 L850,200 Z M817,200 L835,162 M834,200 L852,162 M800,200 V240 H756" }),
    V("solroof", 834, 152), L(812, 216, "Collector", "start"),
    V("solbot", 782, 258, "start"), L(782, 272, "Tank Bottom", "start"));
  g("circ", svPump(898, 225, 0), V("circ", 898, 200), L(898, 255, "Circulation"));
  g("buffer", svTank(73, 290, 34, 56), V("buf", 90, 285), L(90, 362, "Buffer"));
  [1, 2, 3, 4].forEach((n, i) => {
    const x = 640 + i * 84;
    const c = p.circuits.find((k) => k.n === n);
    const full = c && c.name ? c.name : `Circuit ${n}`;
    const label = full.length > 13 ? full.slice(0, 12) + "…" : full;
    const lbl = L(x, 365, label);
    if (label.length > 10) lbl.style.fontSize = "10px";
    g(`hk${n}`, sv("rect", { class: "sym", x: x - 40, y: 350, width: 80, height: 40, rx: 4, fill: "#0b1020" }),
      lbl, V(`hk${n}`, x, 383));
  });
  return svg;
}

function buildPlantSvg(p) {
  if (p.boiler) return buildBoilerSvg(p);
  const svg = sv("svg", { viewBox: "0 0 1080 420", role: "img", "aria-label": "Plant Diagram" });
  const g = (part, ...kids) => { const n = sv("g", { "data-part": part }, ...kids); svg.append(n); return n; };
  const V = (id, x, y, anchor = "middle") => { const t = svText(x, y, "–", "val", anchor); t.id = `pv-${id}`; return t; };
  const L = (x, y, text, anchor = "middle") => svText(x, y, text, "lbl", anchor);

  /* refrigerant: liquid line along the top, suction along the bottom */
  g("refrig",
    svPipe("M620,140 V100 H335", "hi"),           /* condenser -> EEV */
    svPipe("M325,100 H195 V140", "lo"),           /* EEV -> evaporator */
    svPipe("M195,280 V350 H424", "lo"),           /* evaporator -> compressor */
    svPipe("M476,350 H620 V280", "hi"));          /* compressor -> condenser */
  /* heating water: flow at the bottom towards the consumers, return along
     the right and the top back into the condenser; drawn in flow direction
     so the animation runs the right way */
  /* Flow sensor, pressure and flow meter sit in the common flow before the
     diverter valve (x 875), the return sensor and the pump in the common
     return: both ways run through them, hot water as well as heating
     (Dreman65, discussion #30). Behind the valve each way is its own piece
     of pipe, marked like the boiler's, so only the one in use moves. The
     hot water return joins the top line at x 943. */
  const leg = (d, cls, which) => {
    const n = svPipe(d, cls);
    n.dataset.leg = which;
    n.classList.add(`leg-${which}`);   /* the firmware stops a way by this class */
    return n;
  };
  /* Without a hot water tank the valve is no diverter to it: on a Vitocal
     with two circuits and no tank (NerdyProjects, discussion #22) 1842 feeds
     the second circuit through the bypass buffer, and 100 % must not stop
     the heating side. Plain pipes then, which nothing stops. */
  const hk = (d, cls) => (p.dhw ? leg(d, cls, "hk") : svPipe(d, cls));
  svg.append(svPipe("M640,260 H875", "flow"));
  svg.append(hk("M875,260 H990", "flow"));
  svg.append(hk("M990,260 V160 H943", "ret"));
  svg.append(svPipe("M943,160 H640", "ret"));

  g("outside", svSensor(110, 175, false), V("outside", 110, 160), L(110, 196, "Outside"));

  g("fan1", svFan(110, 230), V("fan1", 110, 262));
  g("fan2", svFan(110, 300), V("fan2", 110, 332));
  /* Every heat pump has an evaporator; only its temperature sensor depends
     on the scan. Tied together, a rescan in which 2334 did not answer took
     the whole exchanger out of the picture (homesteffen, discussion #22). */
  g("evap", svHx(170, 140, 50, 140), L(195, 130, "Evaporator"));
  g("evapT", svSensor(195, 300, false), V("evap", 230, 304, "start"));
  g("eev", svValve(330, 100), V("eev", 330, 82), L(330, 124, "EEV"));
  g("fourway", svFourWay(620, 315), V("fourway", 642, 328, "start"), L(642, 342, "4-Way Valve", "start"));
  g("comp", svCompressor(450, 350), L(450, 316, "Compressor"), V("comp", 450, 394));
  g("comprps", V("comprps", 450, 410));
  g("oil", L(500, 304, "Oil", "start"), V("oil", 500, 318, "start"));
  g("suction", svSensor(290, 350, false), V("suctT", 290, 378), svSensor(360, 350, true), V("suctP", 360, 378));
  g("discharge", svSensor(515, 350, false), V("dischT", 515, 378), svSensor(585, 350, true), V("dischP", 585, 378));
  g("cond", svHx(600, 140, 40, 140), L(620, 130, "Condenser"));
  g("cop", V("cop", 585, 145, "end"), L(585, 159, "COP now", "end"));
  g("heatkw", V("heatkw", 585, 180, "end"), L(585, 194, "Thermal", "end"));
  g("elw", V("elw", 585, 215, "end"), L(585, 229, "Electrical", "end"));
  g("jaz", V("jaz", 585, 250, "end"), L(585, 264, "SCOP YTD", "end"));
  g("jazc", V("jazc", 585, 285, "end"), L(585, 299, "SEER YTD", "end"));

  g("pump", svPump(690, 160, 180), L(690, 124, "Pump"), V("pump", 690, 142));
  g("water",
    svSensor(860, 160, false), L(860, 124, "Return"), V("ret", 860, 142),
    svSensor(670, 260, false), V("flow", 670, 290), L(670, 304, "Flow"));
  g("divert", svValve(875, 260), V("divert", 875, 290), L(875, 304, "Diverter"));
  g("circ", svPump(990, 210, -90), V("circ", 1008, 207, "start"), L(1008, 221, "Circulation", "start"));
  g("press", svSensor(735, 260, true), V("press", 735, 290), L(735, 304, "Pressure"));
  g("massflow", svSensor(800, 260, true), V("massflow", 800, 290), L(800, 304, "Flow Rate"));
  g("dhw",
    leg("M875,250 V221 H885", "flow", "dhw"),
    leg("M919,221 H943 V162", "ret", "dhw"),
    svTank(885, 196, 34, 50), L(902, 176, "Hot Water"), V("dhw", 902, 190));
  g("heater", svHeater(730, 218), L(730, 176, "Heater"), V("heater", 730, 190));
  g("buffer", svTank(783, 196, 34, 50), L(800, 176, "Buffer"), V("buf", 800, 190));
  [1, 2, 3, 4].forEach((n, i) => {
    const x = 700 + i * 84;
    const c = p.circuits.find((k) => k.n === n);
    const full = c && c.name ? c.name : `Circuit ${n}`;
    const label = full.length > 13 ? full.slice(0, 12) + "…" : full;
    const lbl = L(x, 373, label);
    if (label.length > 10) lbl.style.fontSize = "10px";
    g(`hk${n}`, sv("rect", { class: "sym", x: x - 40, y: 358, width: 80, height: 40, rx: 4, fill: "#0b1020" }),
      lbl, V(`hk${n}`, x, 391));
  });
  return svg;
}

function plantNumber(slot, v) {
  let x = v;
  if (x && typeof x === "object") x = slot.f && slot.f in x ? x[slot.f] : x.Actual;
  return typeof x === "number" ? x : undefined;
}

/* Pipes move while the machine behind them does: compressor speed drives the
   refrigerant, pump speed the water; 0 % is standstill, 100 % the fastest. */
const plantLiveNum = {};
function plantFlow() {
  const svg = $("plant-svg").querySelector("svg");
  if (!svg) return;
  const set = (sel, pct) => {
    if (pct === undefined) return;
    for (const p of svg.querySelectorAll(sel)) {
      p.classList.toggle("run", pct > 0);
      p.style.animationDuration = `${(0.5 + 2.5 * (1 - Math.min(pct, 100) / 100)).toFixed(2)}s`;
    }
  };
  set(".pipe.hi, .pipe.lo", plantLiveNum.comp);
  set(".pipe.flow, .pipe.ret", plantLiveNum.pump);
  /* The flame burns while the burner modulates; unknown leaves it lit. */
  const flame = svg.querySelector(".flame");
  if (flame && plantLiveNum.mod !== undefined) flame.classList.toggle("out", !(plantLiveNum.mod > 0));
  /* 0 heating, 1 in between, 2 hot water. Unknown: both move. */
  const pos = plantLiveNum.divert;
  if (pos === 0 || pos === 2) {
    for (const n of svg.querySelectorAll(`[data-leg="${pos === 0 ? "dhw" : "hk"}"]`)) n.classList.remove("run");
  }
}

function plantFormat(slot, v) {
  let x = v;
  if (x && typeof x === "object") x = slot.f && slot.f in x ? x[slot.f] : x.Actual;
  if (x === undefined || x === null || typeof x === "object") return "–";
  if (typeof x !== "number") return String(x);
  if (slot.map && slot.map[x] !== undefined) return slot.map[x];
  if (slot.scale) x *= slot.scale;
  const d = slot.d !== undefined ? slot.d : (slot.unit === "%" || slot.unit === "" ? 0 : 1);
  return `${fmtDe(x, d)}${slot.unit ? " " + slot.unit : ""}`;
}

/* ---- battery storage and photovoltaics (Vitocharge) ---- */

/* The energy management unit of a Vitocharge VX3. It stands on its own: a
   house may have one without a heat generator on the same bus. */
function energyDevice() {
  const devs = system.devices || [];
  const has = (d, did) => d.dids.some((x) => x[0] === did);
  return devs.find((d) => /^EMCU/.test(d.prop || "") && (has(d, 1690) || has(d, 1836)))
      || null;
}

/* DID 1577..1582 ElectricalEnergyStorageModule*OperatingData, undecoded in
   the database. Read off one VX3 with six modules: four 16-bit words, then a
   count and up to 16 temperatures (16 bit, 0.1 degC, one pad byte), then a
   count and up to 16 cell voltages (16 bit, mV, three pad bytes). The sum of
   the cells matched the pack voltage of DID 1838 across all six modules.
   Anything that does not look like that is treated as "no module". */
function energyModule(hex) {
  if (typeof hex !== "string" || hex.length < 2 * 64 || /[^0-9a-f]/i.test(hex)) return null;
  const b = (i) => parseInt(hex.substr(2 * i, 2), 16);
  const u16 = (i) => b(i) | (b(i + 1) << 8);
  const nT = b(9), nC = b(58);
  if (!(nT >= 1 && nT <= 16 && nC >= 1 && nC <= 16) || hex.length < 2 * (59 + 5 * nC)) return null;
  const temps = [], cells = [];
  for (let i = 0; i < nT; i++) temps.push(u16(10 + 3 * i) / 10);
  for (let i = 0; i < nC; i++) cells.push(u16(59 + 5 * i));
  if (cells.some((c) => c < 1500 || c > 4500) || temps.some((t) => t > 90)) return null;
  return {
    volts: cells.reduce((a, c) => a + c, 0) / 1000,
    temp: temps.reduce((a, t) => a + t, 0) / temps.length,
    cellMin: Math.min(...cells), cellMax: Math.max(...cells), cells: nC,
  };
}

const energyNum = {};      /* what the picture animates and dims by */

/* One entry per datapoint; `fill` turns the answer into the texts of the
   picture, keyed by element id without the "pv-" prefix. */
function energySlots() {
  const dev = energyDevice();
  if (!dev) return [];
  const S = [];
  const add = (did, fill) => {
    if (dev.dids.some((x) => x[0] === did)) S.push({ id: `en${did}`, energy: true, addr: dev.addr, did, fill });
  };
  const num = (v, f) => {
    const x = v && typeof v === "object" ? v[f] : v;
    return typeof x === "number" ? x : undefined;
  };
  const W = (x) => (x === undefined ? "–" : `${fmtDe(x, 0)} W`);
  const kWh = (wh) => (wh === undefined ? "–"
    : `${(wh / 1000).toLocaleString("en-US", { maximumFractionDigits: wh < 100000 ? 1 : 0 })} kWh`);
  add(1690, (v) => {
    energyNum.pv = num(v, "ActivePower cumulated");
    return { "en-pv": W(energyNum.pv) };
  });
  add(1831, (v) => {
    const o = {};
    for (const n of [1, 2, 3]) { energyNum[`sp${n}`] = num(v, `String${n}`); o[`en-sp${n}`] = W(energyNum[`sp${n}`]); }
    return o;
  });
  add(1833, (v) => {
    const o = {};
    for (const n of [1, 2, 3]) {
      const x = num(v, `String${n}`);
      energyNum[`sv${n}`] = x;
      o[`en-sv${n}`] = x === undefined ? "–" : `${fmtDe(x, 0)} V`;
    }
    return o;
  });
  /* The house takes what the inverter delivers plus what the grid adds. At
     the connection point a positive power is drawn from the grid: at the
     plant this was read off, 0.8 kW from the inverter and 1.5 kW from the
     grid met 2.3 kW of consumption. */
  const house = () => (energyNum.ac === undefined || energyNum.grid === undefined
    ? {} : { "en-house": W(energyNum.house = Math.max(0, energyNum.ac + energyNum.grid)) });
  add(1810, (v) => { energyNum.ac = num(v, "ActivePower"); return { "en-ac": W(energyNum.ac), ...house() }; });
  add(1836, (v) => { energyNum.bat = num(v); return { "en-batp": W(energyNum.bat) }; });
  add(1664, (v) => { const x = num(v); return { "en-soc": x === undefined ? "–" : `${fmtDe(x, 0)} %` }; });
  add(1603, (v) => {
    const x = energyNum.grid = num(v, "ActivePower");
    return { "en-grid": W(x === undefined ? x : Math.abs(x)),
             "en-gridl": x === undefined ? "Grid" : (x < 0 ? "Feed-in" : "Grid Import"), ...house() };
  });
  add(1838, (v) => { const x = num(v); return { "en-batv": x === undefined ? "–" : `${fmtDe(x, 0)} V` }; });
  add(2240, (v) => { const x = num(v, "Actual"); return { "en-batt": x === undefined ? "–" : `${fmtDe(x, 1)} °C` }; });
  add(1826, (v) => { const x = num(v, "Power"); return { "en-nom": x === undefined ? "" : `max. ${fmtDe(x / 1000, 1)} kW` }; });
  add(1802, (v) => ({ "en-today": kWh(num(v, "PhotovoltaicProductionToday")),
                      "en-total": kWh(num(v, "PhotovoltaicProductionTotal")) }));
  for (let n = 1; n <= 6; n++) {
    add(1576 + n, (v) => {
      const m = energyModule(v);
      energyNum[`m${n}`] = !!m;
      return { [`en-m${n}v`]: m ? `${fmtDe(m.volts, 1)} V` : "–",
               [`en-m${n}t`]: m ? `${fmtDe(m.temp, 1)} °C` : "",
               [`en-m${n}c`]: m ? `${fmtDe(m.cellMin / 1000, 2)}–${fmtDe(m.cellMax / 1000, 2)} V` : "" };
    });
  }
  return S;
}

function buildEnergySvg(slots) {
  const svg = sv("svg", { viewBox: "0 0 1000 440", role: "img",
                          "aria-label": "Photovoltaics, Inverter, Battery, and Grid" });
  const has = (did) => slots.some((s) => s.did === did);
  const V = (id, x, y, cls = "val", anchor = "middle") => {
    const t = svText(x, y, plantLive[id] || "–", cls, anchor);
    t.id = `pv-${id}`;
    return t;
  };
  const L = (x, y, text, anchor = "middle") => svText(x, y, text, "lbl", anchor);
  const pipe = (d, cls, key) => {
    const n = svPipe(d, cls);
    n.dataset.en = key;
    return n;
  };
  /* photovoltaic strings, drawn towards the inverter */
  if (has(1831) || has(1833)) {
    const ys = [80, 170, 260];
    ys.forEach((y, i) => {
      const n = i + 1;
      const g = sv("g", { "data-string": n },
        pipe(y === 170 ? `M132,${y} H250` : `M132,${y} H250 V170`, "dc", `sp${n}`),
        sv("g", { class: "sym" },
          sv("path", { d: `M66,${y + 22} L78,${y - 22} H134 L122,${y + 22} Z`, fill: "#0b1020" }),
          sv("path", { d: `M85,${y + 22} L97,${y - 22} M104,${y + 22} L116,${y - 22} M72,${y} H128` })),
        L(100, y + 40, `String ${n}`),
        V(`en-sp${n}`, 192, y - 10),
        V(`en-sv${n}`, 192, y + 20, "lbl"));
      svg.append(g);
    });
  }
  svg.append(pipe("M250,170 H400", "dc", "pv"), V("en-pv", 325, 158), L(325, 190, "PV Total"));
  /* inverter */
  svg.append(
    sv("g", { class: "sym" },
      sv("rect", { x: 400, y: 125, width: 140, height: 90, rx: 6, fill: "#0b1020" }),
      sv("line", { x1: 400, y1: 215, x2: 540, y2: 125 })),
    svText(432, 162, "=", "val"), svText(510, 196, "~", "val"),
    L(470, 115, "Inverter"), V("en-nom", 470, 99, "lbl"));
  /* AC side and the grid connection point */
  svg.append(pipe("M540,170 H680", "ac", "ac"), V("en-ac", 610, 158), L(610, 190, "Inverter AC"),
    /* drawn from the grid towards the house; feeding in runs it backwards */
    pipe("M834,80 H680 V170", "ac", "grid"),
    pipe("M680,170 V225 H832", "ac", "house"),
    sv("g", { class: "sym" },
      sv("circle", { cx: 860, cy: 80, r: 26, fill: "#0b1020" }),
      sv("path", { d: "M860,62 V98 M848,70 H872 M844,80 H876 M860,62 L848,98 M860,62 L872,98" })),
    V("en-grid", 860, 40), V("en-gridl", 860, 124, "lbl"),
    sv("path", { class: "sym", fill: "#0b1020",
                 d: "M832,225 L860,200 L888,225 M838,220 V250 H882 V220" }),
    V("en-house", 930, 222, "val", "start"), L(930, 240, "Load", "start"), L(860, 268, "House"));
  svg.querySelector("#pv-en-gridl").textContent = plantLive["en-gridl"] || "Grid";
  if (has(1802)) {
    svg.append(V("en-today", 880, 335), L(880, 353, "Yield Today"),
               V("en-total", 880, 385), L(880, 403, "Yield Total"));
  }
  /* battery: the pack values on the riser, the modules in a row below */
  if (has(1836) || has(1838) || has(1577)) {
    svg.append(pipe("M470,215 V300", "bat", "bat"),
      V("en-soc", 456, 254, "val", "end"), L(456, 272, "SoC", "end"),
      V("en-batp", 484, 254, "val", "start"), L(484, 272, "Battery", "start"),
      V("en-batv", 600, 254, "lbl"), V("en-batt", 660, 254, "lbl"));
    for (let n = 1; n <= 6; n++) {
      const x = 215 + (n - 1) * 86;
      svg.append(sv("g", { "data-module": n },
        sv("g", { class: "sym" },
          sv("rect", { x, y: 300, width: 78, height: 84, rx: 5, fill: "#0b1020" }),
          sv("path", { d: `M${x + 30},300 V294 H${x + 48} V300` })),
        V(`en-m${n}v`, x + 39, 326),
        V(`en-m${n}t`, x + 39, 346, "lbl"),
        V(`en-m${n}c`, x + 39, 370, "lbl"),
        L(x + 39, 402, `Module ${n}`)));
    }
  }
  return svg;
}

/* What is known to flow moves, in the direction it flows: a string towards
   the inverter, the inverter and the grid towards the house, the grid line
   backwards when feeding in. The battery stays still, the sign convention of
   its power is not established. */
function energyFlow() {
  const svg = $("energy-svg").querySelector("svg");
  if (!svg) return;
  for (const p of svg.querySelectorAll("[data-en]")) {
    const v = energyNum[p.dataset.en];
    const k = p.dataset.en;
    p.classList.toggle("run", k !== "bat" && typeof v === "number" && (k === "grid" ? v !== 0 : v > 0));
    p.classList.toggle("rev", k === "grid" && v < 0);
  }
  for (const g of svg.querySelectorAll("[data-string]")) {
    const n = g.dataset.string;
    g.classList.toggle("dim", energyNum[`sv${n}`] === 0 && !(energyNum[`sp${n}`] > 0));
  }
  for (const g of svg.querySelectorAll("[data-module]")) {
    g.classList.toggle("off", energyNum[`m${g.dataset.module}`] === false);
  }
}

function renderEnergy() {
  const slots = energySlots();
  $("card-plant-energy").hidden = !slots.length;
  const host = $("energy-svg");
  host.innerHTML = "";
  if (!slots.length) return;
  host.append(buildEnergySvg(slots));
  energyFlow();
}

/* ---- control points of the plant ---- */

/* What is worth a control in Home Assistant, by part of the plant. A short
   list on purpose: 161 datapoints of a Vitocal are marked writable, most of
   them time schedules and service parameters nobody wants as a slider. Limits
   by field, because the database only knows the width of the field. */
const ROOM_RANGE = { Comfort: { min: 10, max: 30 }, Standard: { min: 10, max: 30 },
                     Reduced: { min: 10, max: 30 } };
const PLANT_CTL_CIRCUIT = [
  { did: (i) => 880 + i, label: "Heating Curve (Slope, Shift)",
    range: { Gradient: { min: 0.2, max: 3.5 }, Level: { min: -13, max: 40 } } },
  { did: (i) => 424 + 2 * i, label: "Room Temperature Setpoints", range: ROOM_RANGE },
  { did: (i) => 1415 + i, label: "Operating Mode" },
];
const PLANT_CTL_DHW = [
  { did: () => 396, label: "DHW Setpoint Temperature", range: { "*": { min: 10, max: 60 } } },
  { did: () => 531, label: "DHW Operating Mode" },
];
const plantCtlAcc = {};    /* did -> writable according to the database */

async function plantCtlWritable(did) {
  if (!(did in plantCtlAcc)) {
    try {
      const d = await api(`/api/datapoint?did=${did}`);
      plantCtlAcc[did] = /w/.test((d.args && d.args.acc) || "");
    } catch { return false; }
  }
  return plantCtlAcc[did];
}

async function renderPlantControls(p) {
  const list = $("plant-ctl-list");
  const gen = ++renderPlantControls.gen;
  if (!p || !p.probed || !p.roles.indoor) {
    list.innerHTML = "";
    $("plant-ctl-add").disabled = true;
    $("plant-ctl-msg").textContent = p ? "Detect plant first." : "";
    return;
  }
  const dev = p.roles.indoor;
  const groups = p.circuits.map((c) => ({
    title: `Heating Circuit ${c.n}${c.name ? ` "${c.name}"` : ""}`,
    items: PLANT_CTL_CIRCUIT.map((t) => ({ ...t, did: t.did(c.n - 1) })),
  }));
  if (p.dhw) {
    groups.push({ title: "Domestic Hot Water", items: PLANT_CTL_DHW.map((t) => ({ ...t, did: t.did() })) });
  }
  const frag = document.createDocumentFragment();
  let offered = 0;
  for (const g of groups) {
    const rows = [];
    for (const it of g.items) {
      const hit = dev.dids.find((x) => x[0] === it.did);
      if (!hit || !await plantCtlWritable(it.did)) continue;
      const cur = selection.get(pointKey(dev.addr, it.did));
      const ready = cur && cur.enabled && cur.ha;
      const box = el("input", { type: "checkbox", checked: !ready, disabled: !!ready });
      box.dataset.did = it.did;
      box.dataset.len = hit[1];
      box.plantCtl = it;
      /* Spans inside a label are blocks in this stylesheet (form fields with
         a caption above); here they belong on one line with the box. */
      const inline = "display:inline;margin:0";
      rows.push(el("label", { className: "small", style: "display:flex;gap:8px;align-items:baseline;margin:4px 0" }, box,
        el("span", { style: inline, textContent: it.label }),
        el("span", { className: "muted", style: inline,
                     textContent: `DID ${it.did}${ready ? " — already selected" : ""}` })));
      if (!ready) offered++;
    }
    if (rows.length) {
      frag.append(el("div", { style: "margin:10px 0 2px;font-weight:600", textContent: g.title }), ...rows);
    }
  }
  if (gen !== renderPlantControls.gen) return;    /* a newer render overtook this one */
  list.innerHTML = "";
  list.append(frag);
  $("plant-ctl-add").disabled = !offered;
  $("plant-ctl-msg").textContent = list.children.length
    ? (offered ? "" : "All items already selected.")
    : "Database lists none of these datapoints as writable on this plant.";
  api("/api/status").then((s) => { $("plant-ctl-write").hidden = !!s.writeEnabled; }).catch(() => {});
}
renderPlantControls.gen = 0;

async function plantCtlAdd(btn) {
  const p = plantProfile;
  if (!p || !p.roles.indoor) return;
  const dev = p.roles.indoor;
  btn.disabled = true;
  let added = 0, changed = 0;
  try {
    for (const box of $("plant-ctl-list").querySelectorAll("input:checked:not(:disabled)")) {
      const it = box.plantCtl;
      const key = pointKey(dev.addr, it.did);
      const cur = selection.get(key);
      if (cur) {
        /* Limits somebody set by hand stay. */
        cur.enabled = true;
        cur.ha = true;
        if (!cur.range && it.range) cur.range = it.range;
        changed++;
      } else {
        selection.set(key, { ecu: dev.addr, did: it.did, len: Number(box.dataset.len) || 0,
                             enabled: true, interval: 60, mode: "json", topic: "", ha: true,
                             ...(it.range ? { range: it.range } : {}) });
        added++;
      }
    }
    await api("/api/points", { method: "PUT", body: JSON.stringify([...selection.values()]) });
    await loadPoints();
    $("plant-ctl-msg").textContent = `${added} added, ${changed} enabled for Home Assistant.`;
  } catch (e) {
    $("plant-ctl-msg").textContent = e.message;
  }
  await renderPlantControls(p);
  if (added || changed) {
    $("plant-ctl-msg").textContent = `${added} added, ${changed} enabled for Home Assistant.`;
  }
}

function renderPlant() {
  plantProfile = derivePlant();
  renderEnergy();
  renderPlantControls(plantProfile);
  const prof = $("plant-profile");
  prof.innerHTML = "";
  const host = $("plant-svg");
  host.innerHTML = "";
  if (!plantProfile) {
    $("plant-msg").textContent = "No heat generator in scan. Run a scan under System first.";
    $("plant-note").textContent = "";
    return;
  }
  const p = plantProfile;
  const kv = (k, v) => prof.append(el("div", { className: "kv" },
    el("div", { className: "k", textContent: k }), el("div", { className: "v", textContent: v })));
  const yesno = (b) => (b ? "yes" : "no");
  kv("Model", p.model);
  kv("Indoor Unit", p.roles.indoor ? `${p.roles.indoor.addrHex} ${p.roles.indoor.prop}` : "–");
  kv("Outdoor Unit", p.roles.outdoor ? `${p.roles.outdoor.addrHex} ${p.roles.outdoor.prop}` : "none");
  if (!p.probed) {
    $("plant-msg").textContent = "Not probed yet. \"Detect Plant\" reads the configuration.";
    $("plant-note").textContent = "";
    /* The stored probe arrives after the device list at start-up; if the tab
       is already open by then, this is the first chance to run one. */
    if ($("tab-plant").classList.contains("active") && !plantBusy) probePlant();
    return;
  }
  if (p.outdoor) {
    kv("Fans", String(p.fans));
    kv("Expansion Valves", String(p.eev));
    kv("4-Way Valve", yesno(p.fourWay));
  } else {
    kv("Burner Modulation", p.modulation ? "yes (DID 526)" : "not in scan");
  }
  kv("Diverter Valve", p.diverter ? `yes (DID ${p.diverter})` : "no");
  kv("DHW Tank", yesno(p.dhw));
  kv("Buffer Tank", p.buffer.length ? `yes (DID ${p.buffer.join(", ")})` : "no");
  const CIRCUIT_DE = {
    NormalCentralHeating: "Heating", UnderFloorCentralHeating: "Underfloor Heating",
    SwimmingPool: "Swimming Pool", Baseboard: "Baseboard", Radiator: "Radiator",
    RadiantUnderfloorHeating: "Radiant Underfloor", Snowmelt: "Snowmelt",
    AirHandler: "Air Handler", FanCoil: "Fan Coil",
  };
  kv("Heating Circuits", p.circuits.length
     ? p.circuits.map((c) => {
         const bits = [CIRCUIT_DE[c.type] || c.type, c.mixer ? "mixed" : "", c.pump ? "own pump" : ""].filter(Boolean);
         return `${c.name || c.n}${bits.length ? " (" + bits.join(", ") + ")" : ""}`;
       }).join(", ")
     : "none");
  kv("Backup Heater", p.heater ? (p.heaterW ? `${fmtDe(p.heaterW / 1000, 1)} kW` : "yes") : "no");
  kv("Solar", yesno(p.solar));
  kv("Flow Sensor", yesno(p.flowSensor));
  kv("Pressure Sensor", yesno(p.pressure));
  const ACTOR_DE = {
    381: "Heating Circuit Pump", 1842: "Diverter Valve", 1774: "Crankcase Heater",
    1775: "Fan 1", 1776: "Fan 2", 388: "Expansion Valve 1", 390: "Expansion Valve 2",
    491: "Circulation Pump", 386: "Diverter Valve", 1044: "Secondary Pump",
    401: "Pump Circuit 1", 402: "Pump Circuit 2", 403: "Pump Circuit 3", 404: "Pump Circuit 4",
    475: "Mixer Circuit 1", 476: "Mixer Circuit 2", 477: "Mixer Circuit 3", 478: "Mixer Circuit 4",
    354: "Evaporator Tray Heater", 2852: "Air Duct Heater",
    274: "Outside Temp Sensor",
  };
  if (p.actors.length) {
    kv("Actuators & Sensors (DID 1238)", p.actors.map((d) => ACTOR_DE[d] || didNames[d] || `DID ${d}`).join(", "));
  }
  kv("Serial Numbers", [p.serialIndoor, p.serialOutdoor].filter(Boolean).join(" / ") || "–");
  const raw = Object.entries(p.matrix).filter(([, v]) => typeof v === "string").map(([k, v]) => `${k}: ${v}`);
  if (raw.length) {
    prof.append(el("div", { className: "kv", style: "grid-column: 1 / -1" },
      el("div", { className: "k", textContent: "Hydraulics Matrix (raw)" }),
      el("div", { className: "mono small", style: "word-break: break-all; white-space: pre-wrap",
                  textContent: raw.join("\n") })));
  }
  $("plant-msg").textContent = plant.at ? `Probed on ${new Date(plant.at).toLocaleString("en-US")}` : "";

  if (!p.drawable) {
    $("plant-note").textContent = "Neither compressor nor burner in scan: no diagram available yet.";
    return;
  }
  const svg = buildPlantSvg(p);
  const parts = plantParts(p);
  for (const n of svg.querySelectorAll("[data-part]")) {
    if (!parts[n.dataset.part]) n.classList.add("off");
  }
  host.append(svg);
  $("plant-pic-title").textContent = p.boiler ? "Boiler & Hydraulics" : "Refrigerant Circuit & Hydraulics";
  for (const [id, v] of Object.entries(plantLive)) {
    const t = $(`pv-${id}`);
    if (t) t.textContent = v;
  }
  plantFlow();
  $("plant-note").textContent = "";
  plantLiveLoop();
}

function plantActiveSlots(profile) {
  const p = profile || plantProfile;
  if (!p || !p.drawable) return [];
  const parts = plantParts(p);
  return plantSlots(p).filter((s) => parts[s.part] && p.roles[s.role]
                                    && plantHas(p.roles, s.role, s.did)
                                    && (!s.did2 || plantHas(p.roles, s.role, s.did2)));
}

/* The whole picture in one round every five seconds, only while the tab
   shows: per device one call that reads its datapoints back to back
   (NerdyProjects, discussion #22). One value a second left a value at the
   end of the list twenty seconds old and the picture never of one moment.
   The bus load is about the same; what goes is the stagger. Rounds stay
   strictly in sequence: every read is a bus round trip inside the HTTP
   server, and two calls at once would queue and stall the status poll. */
const PLANT_ROUND_MS = 5000;
const PLANT_BATCH = 24;   /* READ_MAX_BATCH in httpd_api.c */

/* A value made of two datapoints: the COP is heat over electricity, and
   only while both are above zero -- a standing compressor has none. */
function plantCombine(s, a, b) {
  const x = plantNumber(s, a), y = plantNumber({ f: s.f2 }, b);
  if (x === undefined || y === undefined) return undefined;
  if (s.op === "div") return x > 0 && y > 0 ? x / y : undefined;
  if (s.op === "add") return x + y;
  return undefined;
}

function plantApply(s, value) {
  if (s.energy) {
    for (const [id, text] of Object.entries(s.fill(value))) {
      plantLive[id] = text;
      const n = $(`pv-${id}`);
      if (n) n.textContent = text;
    }
    return;
  }
  const t = $(`pv-${s.id}`);
  plantLive[s.id] = plantFormat(s, value);
  if (t) { t.textContent = plantLive[s.id]; t.classList.remove("stale"); }
  if (s.id === "comp" || s.id === "pump" || s.id === "divert" || s.id === "mod") {
    plantLiveNum[s.id] = plantNumber(s, value);
    /* A boiler's valve reports positions 0, 1, 2 (its slot has a map); a
       heat pump's a percentage, 0 % heating and 100 % hot water, which maps
       onto the same three. */
    const dv = plantLiveNum.divert;
    if (s.id === "divert" && !s.map && dv !== undefined) {
      plantLiveNum.divert = dv <= 0 ? 0 : dv >= 100 ? 2 : 1;
    }
  }
}

function plantStale(s) {
  const t = s.energy ? null : $(`pv-${s.id}`);
  if (t) t.classList.add("stale");
}

async function plantLiveLoop() {
  if (plantRunning) return;
  plantRunning = true;
  const gen = ++plantGen;
  const visible = () => $("tab-plant").classList.contains("active") && gen === plantGen;
  try {
    while (visible()) {
      const t0 = Date.now();
      const slots = plantActiveSlots().concat(energySlots());
      if (!slots.length) break;
      /* Per device, each datapoint once even where two slots show it. */
      const byAddr = new Map();
      const pairs = [];
      const derived = [];
      for (const s of slots) {
        if (s.derived) { derived.push(s); continue; }
        const addr = s.energy ? s.addr : plantProfile.roles[s.role].addr;
        if (!byAddr.has(addr)) byAddr.set(addr, new Map());
        const dids = byAddr.get(addr);
        if (!dids.has(s.did)) dids.set(s.did, []);
        if (s.did2) {
          /* read with the rest, shown once both are in */
          if (!dids.has(s.did2)) dids.set(s.did2, []);
          pairs.push({ s, addr });
        } else {
          dids.get(s.did).push(s);
        }
      }
      const vals = new Map();
      for (const [addr, dids] of byAddr) {
        const list = [...dids.keys()];
        for (let i = 0; i < list.length && visible(); i += PLANT_BATCH) {
          const chunk = list.slice(i, i + PLANT_BATCH);
          let got = new Map();
          try {
            const r = await api(`/api/read?ecu=${addr}&did=${chunk.join(",")}`);
            /* A single datapoint comes back the old way, as one value. */
            if (Array.isArray(r.values)) {
              for (const v of r.values) if (!v.error) got.set(v.did, v.value);
            } else if (chunk.length === 1) {
              got.set(chunk[0], r.value);
            }
          } catch { got = new Map(); }
          for (const did of chunk) {
            if (got.has(did)) vals.set(`${addr}:${did}`, got.get(did));
            for (const s of dids.get(did)) {
              if (got.has(did)) {
                try { plantApply(s, got.get(did)); } catch { plantStale(s); }
              } else {
                plantStale(s);
              }
            }
          }
        }
      }
      if (derived.length && visible()) {
        let d = {};
        try { d = await api("/api/derived"); } catch { d = {}; }
        for (const s of derived) {
          const x = typeof d[s.derived] === "number" ? d[s.derived] : undefined;
          const t = $(`pv-${s.id}`);
          plantLive[s.id] = plantFormat(s, x);
          if (t) t.textContent = plantLive[s.id];
        }
      }
      for (const { s, addr } of pairs) {
        const x = plantCombine(s, vals.get(`${addr}:${s.did}`), vals.get(`${addr}:${s.did2}`));
        const t = $(`pv-${s.id}`);
        plantLive[s.id] = plantFormat(s, x);
        if (t) t.textContent = plantLive[s.id];
      }
      plantFlow();
      energyFlow();
      const wait = PLANT_ROUND_MS - (Date.now() - t0);
      if (wait > 0 && visible()) await plantSleep(wait);
    }
  } finally {
    plantRunning = false;
  }
}

/* ---- Home Assistant: the same picture as a picture-elements card ---- */

/* Home Assistant builds the entity id of a discovered sensor from the device
   name and the entity name, both slugified. Discovery here names the device
   after the base topic and the entity after datapoint and field. */
function plantHaEntity(slot) {
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const base = ($("mq-base") && $("mq-base").value) || "open3e";
  const name = `${didNames[slot.did] || "did" + slot.did}${slot.f ? " " + slot.f : ""}`;
  return `sensor.${slug(base)}_${slug(name)}`;
}

/* Whether discovery announces this slot's sensor with a unit: it takes the
   unit from the database entry of the field the slot shows. Unknown counts
   as "has one", so a failed lookup cannot put a second unit on the card. */
async function plantHaHasUnit(slot) {
  try {
    const d = await api(`/api/datapoint?did=${slot.did}`);
    const subs = d.args && d.args.subTypes;
    const leaf = Array.isArray(subs) ? subs.find((t) => t.id === (slot.f || "Actual")) : d;
    return !leaf || !!(leaf.args && leaf.args.unit);
  } catch { return true; }
}

/* Every datapoint the picture uses goes into the selection with the HA flag,
   so discovery announces the sensors the card refers to. Existing entries
   keep their interval and mode; only the flag is switched on. */
async function plantHaPoints(btn) {
  const p = plantProfile;
  if (!p || !p.drawable) return;
  btn.disabled = true;
  let added = 0, flagged = 0;
  try {
    for (const s of plantActiveSlots()) {
      const dev = p.roles[s.role];
      const key = pointKey(dev.addr, s.did);
      const cur = selection.get(key);
      if (cur) {
        if (!cur.ha) { cur.ha = true; flagged++; }
        continue;
      }
      const hit = dev.dids.find((x) => x[0] === s.did);
      selection.set(key, { ecu: dev.addr, did: s.did, len: hit ? hit[1] : 0, enabled: true,
                           interval: 15, mode: "json", topic: "", ha: true });
      added++;
    }
    await api("/api/points", { method: "PUT", body: JSON.stringify([...selection.values()]) });
    await loadPoints();
    $("plant-ha-msg").textContent = `${added} datapoints added, ${flagged} enabled for HA.`;
  } catch (e) {
    $("plant-ha-msg").textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

/* The picture without values: the stylesheet's rules travel inside, since the
   file is loaded as an image, and the dark ground becomes a rectangle. */
function plantBackgroundSvg(p) {
  const svg = buildPlantSvg(p);
  const parts = plantParts(p);
  for (const n of svg.querySelectorAll("[data-part]")) {
    if (!parts[n.dataset.part]) n.remove();
  }
  for (const t of svg.querySelectorAll("text.val")) t.remove();
  svg.prepend(sv("rect", { width: "100%", height: "100%", fill: "#0b1020" }));
  const style = sv("style", {});
  style.textContent =
    "text{font:13px Arial,Helvetica,sans-serif;fill:#e6edf3}text.lbl{font-size:11px;fill:#9198a1}"
    + ".sym{fill:none;stroke:#e6edf3;stroke-width:2}"
    + ".pipe{fill:none;stroke-width:4;stroke-linecap:round;stroke-linejoin:round;"
    + "stroke-dasharray:12 10;animation:f 1.2s linear infinite}@keyframes f{to{stroke-dashoffset:-22}}"
    + ".hi{stroke:#f97316}.lo{stroke:#38bdf8}.flow{stroke:#ef4444}.ret{stroke:#60a5fa}"
    + ".flame{stroke:#f97316}";
  svg.prepend(style);
  return new XMLSerializer().serializeToString(svg);
}

/* The same picture with {{id}} where the values go, and the list of what
   belongs there: the firmware fills it every minute and publishes it, so a
   dashboard that can only show an image (Grafana, a wall display) gets the
   values too. Built from the same drawing as everything else. */
function plantLiveTemplate(p) {
  const svg = buildPlantSvg(p);
  const parts = plantParts(p);
  for (const n of svg.querySelectorAll("[data-part]")) {
    if (!parts[n.dataset.part]) n.remove();
  }
  for (const t of svg.querySelectorAll("text.val")) {
    t.textContent = `{{${t.id.replace(/^pv-/, "")}}}`;
  }
  svg.prepend(sv("rect", { width: "100%", height: "100%", fill: "#0b1020" }));
  const style = sv("style", {});
  style.textContent =
    "text{font:13px Arial,Helvetica,sans-serif;fill:#e6edf3}text.val{font-weight:600}"
    + "text.lbl{font-size:11px;fill:#9198a1}.sym{fill:none;stroke:#e6edf3;stroke-width:2}"
    + ".pipe{fill:none;stroke-width:4;stroke-linecap:round;stroke-linejoin:round;"
    + "stroke-dasharray:12 10;animation:f 1.2s linear infinite}@keyframes f{to{stroke-dashoffset:-22}}"
    + ".hi{stroke:#f97316}.lo{stroke:#38bdf8}.flow{stroke:#ef4444}.ret{stroke:#60a5fa}"
    + ".flame{stroke:#f97316}";
  svg.prepend(style);
  return new XMLSerializer().serializeToString(svg);
}
function plantLiveSlots(p) {
  return plantActiveSlots(p).map((s) => ({
    id: s.id, ecu: p.roles[s.role].addr, did: s.did,
    ...(s.f ? { f: s.f } : {}), unit: s.unit || "",
    ...(s.d !== undefined ? { d: s.d } : {}),
    ...(s.scale ? { scale: s.scale } : {}),
    ...(s.map ? { map: s.map } : {}),
    ...(s.did2 ? { did2: s.did2, op: s.op, ...(s.f2 ? { f2: s.f2 } : {}) } : {}),
    ...(s.derived ? { derived: s.derived } : {}),
  }));
}

async function plantPut(path, body) {
  const r = await fetch(path, { method: "PUT", body });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
}

async function plantHaCard(btn) {
  const p = plantProfile;
  if (!p || !p.drawable) return;
  btn.disabled = true;
  try {
    await plantPut("/api/plant/svg", plantBackgroundSvg(p));
    await plantPut("/api/plant/live", plantLiveTemplate(p));
    await plantPut("/api/plant/slots", JSON.stringify(plantLiveSlots(p)));
    /* Positions come from the drawn picture itself, so card and picture never
       drift apart; percentages because the card scales with the dashboard. */
    const svg = buildPlantSvg(p);
    const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    const base = ($("mq-base") && $("mq-base").value) || "open3e";
    /* The picture itself: as an image entity when MQTT is on, since Home
       Assistant then serves it from anywhere; the gateway's own URL only works
       on the LAN and not from an https dashboard. */
    const mqttOn = $("mq-enabled") && $("mq-enabled").checked;
    const lines = ["type: picture-elements"];
    if (mqttOn) {
      lines.push(`image_entity: image.${slug(base)}_anlagenschema`,
                 `# Alternative without MQTT image: image: /local/plant.svg (copy from "Download SVG" to config/www)`,
                 `# Live rendered SVG (Grafana etc.): MQTT topic ${base}/plant/live, retained, image/svg+xml, every minute; Base64 at ${base}/plant/live/b64`);
    } else {
      lines.push(`image: /local/plant.svg`,
                 `# Copy file from "Download SVG" to config/www; on LAN http://${location.host}/plant.svg also works`);
    }
    lines.push("elements:");
    for (const s of plantActiveSlots()) {
      const t = svg.querySelector(`#pv-${s.id}`);
      /* A computed value has no datapoint sensor; the COP has one of its own,
         announced by the firmware with this entity id (ha_disco.c). */
      const entity = s.id === "cop" ? `sensor.${slug(base)}_cop`
        : s.derived ? `sensor.${slug(base)}_${s.derived}`
        : (s.did2 ? null : plantHaEntity(s));
      if (!t || !entity) continue;
      const anchor = t.getAttribute("text-anchor");
      /* percentages of the picture, whatever its viewBox */
      const [, , vbW, vbH] = svg.getAttribute("viewBox").split(/\s+/).map(Number);
      let left = Number(t.getAttribute("x")) * 100 / vbW;
      const top = Number(t.getAttribute("y")) * 100 / vbH - 1.2;
      if (anchor === "start") left += 3;
      if (anchor === "end") left -= 3;
      lines.push(`  - type: state-label`,
                 `    entity: ${entity}`);
      /* Home Assistant appends a unit only where the database has one. */
      if (s.unit && !s.did2 && !s.derived && !(await plantHaHasUnit(s))) lines.push(`    suffix: " ${s.unit}"`);
      lines.push(
                 `    style:`,
                 `      top: ${top.toFixed(1)}%`,
                 `      left: ${left.toFixed(1)}%`,
                 `      color: "#e6edf3"`,
                 `      font-weight: "600"`,
                 `      font-size: 13px`);
    }
    const ta = $("plant-ha-yaml");
    ta.value = lines.join("\n");
    ta.hidden = false;
    $("plant-ha-copy").hidden = false;
    $("plant-ha-msg").textContent = `Diagram saved${mqttOn ? ` and published via MQTT; live SVG updates every minute at ${base}/plant/live` : ""}, ${plantActiveSlots().length} values in card.`;
  } catch (e) {
    $("plant-ha-msg").textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

/* Opening the tab: draw from what is stored, probe once if nothing is. */
function onPlantShown() {
  if (!plantProfile) renderPlant();
  if (plantProfile && !plantProfile.probed && !plantBusy) {
    probePlant();
  } else {
    plantLiveLoop();
  }
}

async function poll() {
  try {
    const s = await api("/api/status");
    renderStatus(s);
    renderScan(s.scan);
    if ($("tab-meter").classList.contains("active")) {
      /* One after the other, not both at once: this tab produces the two
         largest answers the device has, and asking for them in parallel is
         what pushed the connection count over the edge. */
      loadMeter().then(loadCollect).catch(() => {});
    }
    /* Only while the status page is open: the snapshot walks every task. */
    if ($("tab-status").classList.contains("active")) {
      loadSysinfo();
    }
    if ($("tab-trace").classList.contains("active")) {
      traceStatus().then((st) => {
        /* Fetch the frames the moment capture ends, so an event that fired
           while nobody was looking is on screen when they come back. */
        if (st && st.triggered && !st.running && !traceFrames.length) {
          traceLoad();
        }
      });
    }
  } catch {
    pill($("hdr-can"), false, "offline");
  }
}

(async function main() {
  let status;
  try {
    status = await api("/api/status");
  } catch (e) {
    document.body.innerHTML =
      `<main><div class="card"><h2>Cannot Connect to Device</h2>
       <p class="muted">${e.message}</p></div></main>`;
    return;
  }

  /* Setup mode with no station connection means a first boot: show only the
     setup page. If the setup AP is up *alongside* a working connection the
     device merely failed to join once, so the full interface is more useful. */
  if (status.net.setupMode && status.net.state === "setup") {
    initSetup();
    return;
  }

  initApp();
  renderStatus(status);
  renderScan(status.scan);
  /* One second while a scan is running so the progress bar moves, five
     otherwise: each poll is an HTTP round trip to a device that is also
     driving a CAN bus. */
  let tick = 0;
  setInterval(() => {
    if (scanning || ++tick >= 5) {
      tick = 0;
      poll();
    }
  }, 1000);
})();
