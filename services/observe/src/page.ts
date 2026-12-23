/**
 * The single local Observe page. Self-contained (no CDN, fonts or external
 * scripts), so it works on a site LAN with no internet. It polls /api/state.
 *
 * UX rules it follows: simulated data is labelled on every view, estimates
 * are labelled as estimates with their interval, "insufficient evidence" is
 * shown rather than a made-up number, and the page offers no controls.
 */
export function renderObservePage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ClusterStore Observe</title>
<style>
  :root { --bg:#0f1418; --panel:#171e24; --line:#2a343d; --text:#e6edf3; --dim:#8b98a5;
          --good:#3fb68b; --suspect:#d9a441; --bad:#e5534b; --flow:#5aa9e6; }
  * { box-sizing:border-box; }
  body { margin:0; font:14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  header { display:flex; align-items:baseline; gap:16px; padding:14px 20px; border-bottom:1px solid var(--line); }
  header h1 { font-size:16px; margin:0; letter-spacing:.02em; }
  header .meta { color:var(--dim); font-size:12px; }
  .ro { margin-left:auto; font-size:12px; color:var(--dim); border:1px solid var(--line); padding:2px 8px; border-radius:10px; }
  #sim { display:none; background:#5b3a00; color:#ffd58a; padding:8px 20px; font-weight:600; letter-spacing:.04em; }
  main { display:grid; grid-template-columns: 1.4fr 1fr; gap:16px; padding:16px 20px; }
  section { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:14px 16px; }
  h2 { font-size:12px; text-transform:uppercase; letter-spacing:.08em; color:var(--dim); margin:0 0 10px; font-weight:600; }
  .state { font-size:28px; font-weight:650; }
  .state.outage { color:var(--suspect); } .state.grid_available { color:var(--good); } .state.unknown { color:var(--dim); }
  .big { font-size:34px; font-weight:650; font-variant-numeric:tabular-nums; }
  .interval { color:var(--dim); font-variant-numeric:tabular-nums; }
  .tag { display:inline-block; font-size:11px; padding:1px 6px; border-radius:4px; border:1px solid var(--line); color:var(--dim); margin-left:6px; vertical-align:middle; }
  table { width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums; }
  td, th { padding:5px 6px; border-bottom:1px solid var(--line); text-align:left; font-size:13px; }
  th { color:var(--dim); font-weight:500; }
  .q { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; }
  .q.good { background:var(--good); } .q.suspect { background:var(--suspect); } .q.bad { background:var(--bad); }
  .alarm { padding:6px 0; border-bottom:1px solid var(--line); }
  .alarm.critical b { color:var(--bad); } .alarm.warning b { color:var(--suspect); }
  svg text { fill:var(--text); font-size:12px; } svg .sub { fill:var(--dim); font-size:11px; }
  .node { fill:#1e272f; stroke:var(--line); }
  .wire { stroke:var(--line); stroke-width:3; } .wire.live { stroke:var(--flow); }
  footer { color:var(--dim); font-size:12px; padding:0 20px 16px; }
  #stale { color:var(--bad); display:none; }
  @media (max-width: 900px) { main { grid-template-columns:1fr; } }
</style>
</head>
<body>
<div id="sim">SIMULATED DATA: not from real equipment</div>
<header>
  <h1>ClusterStore Observe</h1>
  <span class="meta" id="site">connecting…</span>
  <span class="ro">read-only · cannot control equipment</span>
</header>
<main>
  <section>
    <h2>Power flow</h2>
    <svg viewBox="0 0 560 260" width="100%" role="img" aria-label="Site power flow">
      <line id="w-grid" class="wire" x1="110" y1="60" x2="280" y2="130"/>
      <line id="w-pv" class="wire" x1="450" y1="60" x2="280" y2="130"/>
      <line id="w-bat" class="wire" x1="110" y1="200" x2="280" y2="130"/>
      <line id="w-load" class="wire" x1="450" y1="200" x2="280" y2="130"/>
      <line id="w-gen" class="wire" x1="280" y1="240" x2="280" y2="130"/>
      <circle cx="280" cy="130" r="10" class="node"/>
      <g><rect x="20" y="30" width="150" height="56" rx="6" class="node"/><text x="32" y="52">Grid</text><text id="t-grid" x="32" y="73" class="sub">—</text></g>
      <g><rect x="390" y="30" width="150" height="56" rx="6" class="node"/><text x="402" y="52">Solar</text><text id="t-pv" x="402" y="73" class="sub">—</text></g>
      <g><rect x="20" y="172" width="150" height="56" rx="6" class="node"/><text x="32" y="194">Battery</text><text id="t-bat" x="32" y="215" class="sub">—</text></g>
      <g><rect x="390" y="172" width="150" height="56" rx="6" class="node"/><text x="402" y="194">Load</text><text id="t-load" x="402" y="215" class="sub">—</text></g>
      <text id="t-gen" x="292" y="250" class="sub">generator —</text>
    </svg>
  </section>
  <section>
    <h2>Site supply</h2>
    <div id="outage" class="state unknown">unknown</div>
    <p class="interval" id="outage-sub"></p>
    <h2 style="margin-top:18px">Hours remaining <span class="tag">estimate</span></h2>
    <div class="big" id="hours">—</div>
    <div class="interval" id="hours-sub">waiting for data</div>
    <h2 style="margin-top:18px">Measured capacity <span class="tag">from outages</span></h2>
    <div class="big" id="cap">—</div>
    <div class="interval" id="cap-sub">no outage measured yet</div>
  </section>
  <section>
    <h2>Data quality <span id="dq" class="tag">—</span></h2>
    <table><thead><tr><th>Signal</th><th>Value</th><th>Source</th><th>Age</th></tr></thead><tbody id="signals"></tbody></table>
  </section>
  <section>
    <h2>Alarms</h2>
    <div id="alarms"><span class="interval">none</span></div>
    <h2 style="margin-top:18px">Advice <span class="tag">shadow · not actioned</span></h2>
    <div id="advice"><span class="interval">none</span></div>
    <h2 style="margin-top:18px">Evidence log</h2>
    <div class="interval" id="log">—</div>
  </section>
</main>
<footer>Updated <span id="updated">—</span> <span id="stale">· page has lost contact with the Observe device</span></footer>
<script>
const fmtW = (w) => w == null ? "—" : Math.abs(w) >= 1000 ? (w/1000).toFixed(2) + " kW" : Math.round(w) + " W";
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]));
function sig(state, name) { const s = state.signals[name]; return s && s.quality !== "bad" ? s.value : null; }
function setWire(id, watts) { document.getElementById(id).classList.toggle("live", watts != null && Math.abs(watts) > 20); }
function render(state) {
  document.getElementById("sim").style.display = state.simulated ? "block" : "none";
  document.getElementById("site").textContent = state.siteId + " · " + state.deviceId;
  const grid = sig(state, "grid_power_w"), pv = sig(state, "pv_power_w"), load = sig(state, "load_power_w");
  let bat = sig(state, "battery_power_w");
  if (bat == null && sig(state, "battery_current_a") != null && sig(state, "battery_voltage_v") != null) bat = sig(state, "battery_current_a") * sig(state, "battery_voltage_v");
  document.getElementById("t-grid").textContent = state.outage === "outage" ? "OUTAGE" : fmtW(grid);
  document.getElementById("t-pv").textContent = fmtW(pv);
  document.getElementById("t-bat").textContent = bat == null ? "—" : (bat < 0 ? "discharging " : "charging ") + fmtW(Math.abs(bat));
  document.getElementById("t-load").textContent = fmtW(load);
  const gen = state.signals.generator_running;
  document.getElementById("t-gen").textContent = "generator " + (gen ? (gen.value ? "running" : "off") : "—");
  setWire("w-grid", grid); setWire("w-pv", pv); setWire("w-bat", bat); setWire("w-load", load); setWire("w-gen", gen && gen.value ? 1000 : 0);
  const o = document.getElementById("outage");
  o.className = "state " + state.outage;
  o.textContent = state.outage === "outage" ? "Grid outage" : state.outage === "grid_available" ? "Grid available" : "Grid state unknown";
  const intel = state.intelligence || {};
  const ev = intel.currentOutage;
  document.getElementById("outage-sub").textContent = ev ? "Outage since " + new Date(ev.startedAt).toLocaleString() : "";
  const a = intel.autonomy || {};
  if (a.status === "estimate") {
    document.getElementById("hours").textContent = a.p50Hours.toFixed(1) + " h";
    document.getElementById("hours-sub").textContent = "90% interval " + a.p05Hours.toFixed(1) + "–" + a.p95Hours.toFixed(1) + " h · " + (a.basis || "");
  } else {
    document.getElementById("hours").textContent = "—";
    document.getElementById("hours-sub").textContent = "Insufficient evidence" + (a.reasons ? ": " + a.reasons.join(", ") : "");
  }
  const c = intel.capacity || {};
  if (c.status === "estimate") {
    document.getElementById("cap").textContent = c.capacityAh.p50.toFixed(0) + " Ah (" + c.relativeToNameplatePct.p50.toFixed(0) + "% of nameplate)";
    document.getElementById("cap-sub").textContent = "90% interval " + c.capacityAh.p05.toFixed(0) + "–" + c.capacityAh.p95.toFixed(0) + " Ah · measured " + new Date(c.windowEnd).toLocaleString() + (c.conditions.meanTemperatureC != null ? " at " + c.conditions.meanTemperatureC + " °C" : "");
  } else if (c.status === "lower_bound") {
    document.getElementById("cap").textContent = "≥ " + c.capacityAtLeastAh.toFixed(0) + " Ah";
    document.getElementById("cap-sub").textContent = "Lower bound only: " + (c.reasons || []).join(", ");
  } else {
    document.getElementById("cap").textContent = "—";
    document.getElementById("cap-sub").textContent = "Insufficient evidence" + (c.reasons ? ": " + c.reasons.join(", ") : "");
  }
  const recs = (intel.recommendations || []).slice(-3).reverse();
  document.getElementById("advice").innerHTML = recs.length === 0 ? "<span class='interval'>none</span>" :
    recs.map((r) => "<div class='alarm warning'><b>" + esc(r.wouldAdvise) + "</b><br><span class='interval'>" + esc(r.rationale) + (r.outcome ? " · outcome: " + esc(r.outcome.result) : "") + "</span></div>").join("");
  const dq = state.dataQuality;
  const dqEl = document.getElementById("dq"); dqEl.textContent = dq.overall + " · " + dq.good + " good / " + dq.suspect + " suspect / " + dq.bad + " bad";
  const now = Date.parse(state.generatedAt);
  document.getElementById("signals").innerHTML = Object.entries(state.signals).sort().map(([name, s]) => {
    const v = s.value == null ? "—" : typeof s.value === "boolean" ? (s.value ? "yes" : "no") : (+s.value).toFixed(2) + " " + s.unit;
    const age = Math.max(0, Math.round((now - Date.parse(s.sampledAt)) / 1000));
    return "<tr><td><span class='q " + s.quality + "' title='" + esc((s.reasons||[]).join(", ") || s.quality) + "'></span>" + esc(name) + "</td><td>" + esc(v) + "</td><td>" + esc(s.source.replace("_", " ")) + "</td><td>" + age + " s</td></tr>";
  }).join("");
  document.getElementById("alarms").innerHTML = state.alarms.length === 0 ? "<span class='interval'>none</span>" :
    state.alarms.map((al) => "<div class='alarm " + al.severity + "'><b>" + esc(al.code) + "</b> " + esc(al.message) + "<br><span class='interval'>since " + esc(new Date(al.since).toLocaleString()) + "</span></div>").join("");
  const log = state.log, up = state.uplink;
  document.getElementById("log").textContent = log ? ("records " + log.tailSeq + "–" + log.headSeq + (up ? " · UtilityCore has stored through " + up.ackedThroughSeq + " (" + up.backlog + " waiting" + (up.connected ? "" : ", offline") + ")" : " · no uplink configured")) : "—";
  document.getElementById("updated").textContent = new Date(state.generatedAt).toLocaleTimeString();
}
async function poll() {
  try {
    const response = await fetch("/api/state", { cache: "no-store" });
    render(await response.json());
    document.getElementById("stale").style.display = "none";
  } catch (error) {
    document.getElementById("stale").style.display = "inline";
  }
}
poll(); setInterval(poll, 2000);
</script>
</body>
</html>`;
}
