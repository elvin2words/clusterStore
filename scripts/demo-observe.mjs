// npm run demo:observe [-- --out <dir>]
//
// Replays a SIMULATED site through several outages with the real Observe
// runtime, shows autonomy forecasts and how they scored, seals every record,
// anchors the chain head off-device, produces the one-page health report,
// verifies it offline, then shows that each kind of tampering is detected.
// Exit code 0 only if the genuine bundle verifies AND every tampering is caught.
import { generateKeyPairSync } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ObserveRuntime,
  ReferenceIngestReceiver,
  ReplaySource,
  generateDeviceKey,
  renderHealthReportHtml,
  verificationSummary,
  verifyEvidenceBundle,
  LIMITATIONS
} from "../services/observe/src/index.ts";
import { LoopbackBus } from "../services/observe/src/uplink/loopback.ts";
import { simulateDemoSite } from "../services/observe/src/sim/lfp-site-simulator.ts";
import { TAMPER_CASES } from "../services/observe/src/validation/tamper.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outIndex = process.argv.indexOf("--out");
const outDir = path.resolve(outIndex >= 0 ? process.argv[outIndex + 1] : path.join(root, "demo-output"));
const say = (text = "") => console.log(text);
const hours = (h) => `${h.toFixed(1)} h`;
const at = (iso) => iso.slice(0, 16).replace("T", " ");

say("==================================================================");
say(" ClusterStore Observe demo          ALL DATA BELOW IS SIMULATED");
say("==================================================================");

const work = await mkdtemp(path.join(tmpdir(), "cs-observe-demo-"));
await mkdir(outDir, { recursive: true });
let exitCode = 1;
try {
  // 1. Per-device key, outside the repository (the runtime refuses one inside a git work tree).
  const key = await generateDeviceKey(path.join(work, "device-key"));
  await copyFile(key.publicKeyPath, path.join(outDir, "device.pub.pem"));
  say(`device key ${key.keyId} created outside the repo (private key never leaves ${path.dirname(key.privateKeyPath)})`);

  // 2. Simulated site, replayed through the real read-only runtime.
  const site = simulateDemoSite();
  const profile = {
    assetId: "battery-1",
    chemistry: "LFP",
    seriesCells: 16,
    nominalCapacityAh: 200,
    samplePeriodS: 30,
    currentSensor: { gainErrorPct: 1.2, offsetA: 0.3, provenance: "SIMULATED shunt spec, max error" }
  };
  const bus = new LoopbackBus();
  const config = {
    profile: "observe",
    siteId: "demo-site",
    deviceId: "observe-demo-01",
    sampleIntervalMs: 30_000,
    sources: [{ kind: "replay", id: "site-replay", path: "in-memory" }],
    // fsync off only to keep the demo fast; the production default is on.
    log: { directory: path.join(work, "log"), fsync: false },
    cursorPath: path.join(work, "cursor.json"),
    uplink: { mqtt: { kind: "mqtt-tcp", host: "loopback", port: 0, clientId: "demo" }, maxInFlight: 1000, pumpIntervalMs: 5 },
    battery: profile,
    evidence: { privateKeyPath: key.privateKeyPath }
  };
  const receiver = new ReferenceIngestReceiver({ siteId: config.siteId, deviceId: config.deviceId, transport: bus.endpoint() });
  await receiver.start();
  const runtime = new ObserveRuntime({
    config,
    sources: [new ReplaySource("site-replay", site.snapshots)],
    transport: bus.endpoint()
  });
  await runtime.start({ schedule: false });

  say();
  say(`replaying ${site.snapshots.length} samples (${hours((Date.parse(site.snapshots.at(-1).sampledAt) - Date.parse(site.snapshots[0].sampledAt)) / 3.6e6)} of site time)`);
  const forecastShown = new Set();
  while (!runtime.replayFinished()) {
    for (const record of await runtime.runCycle()) {
      if (record.kind !== "event" || !record.event.startsWith("intelligence.")) continue;
      const d = record.detail;
      switch (record.event) {
        case "intelligence.full_charge_reference":
          say(`  ${at(record.at)}  full charge recognised (charger tapered at ${d.voltageV.toFixed(1)} V)`);
          break;
        case "intelligence.outage_started":
          say(`  ${at(record.at)}  GRID OUTAGE`);
          break;
        case "intelligence.autonomy_forecast":
          if (!forecastShown.has(d.outageStartedAt)) {
            forecastShown.add(d.outageStartedAt);
            say(
              d.status === "estimate"
                ? `  ${at(record.at)}    forecast backup ${hours(d.p50Hours)} (90%: ${hours(d.p05Hours)}-${hours(d.p95Hours)}), capacity basis: ${d.capacityBasis}`
                : `  ${at(record.at)}    forecast: insufficient evidence (${d.reasons.join(", ")})`
            );
          }
          break;
        case "intelligence.shadow_recommendation":
          say(`  ${at(record.at)}    [shadow advice, not actioned] ${d.wouldAdvise}`);
          break;
        case "intelligence.battery_exhausted":
          say(`  ${at(record.at)}    battery reached low-voltage cut-off: critical load lost`);
          break;
        case "intelligence.outage_ended":
          say(`  ${at(record.at)}  grid back after ${hours(d.durationH)}`);
          break;
        case "intelligence.forecast_scored":
          if (d.forecastAt === d.outageStartedAt) {
            say(`               first forecast scored: ${d.verdict} (actual ${d.censored ? ">= " : ""}${hours(d.actualHours)})`);
          }
          break;
        case "intelligence.capacity_assessed":
          say(
            d.status === "estimate"
              ? `               capacity measured: ${d.capacityAh.p50.toFixed(1)} Ah (90%: ${d.capacityAh.p05.toFixed(1)}-${d.capacityAh.p95.toFixed(1)}), ${d.relativeToNameplatePct.p50.toFixed(0)}% of nameplate`
              : d.status === "lower_bound"
                ? `               capacity: at least ${d.capacityAtLeastAh.toFixed(1)} Ah (lower bound only)`
                : `               capacity: insufficient evidence (${d.reasons.filter((r) => r !== "bms_soc_not_used").join(", ")})`
          );
          break;
        default:
          break;
      }
    }
  }
  const scores = runtime.state().intelligence.forecastScoring;
  say(`  forecasts scored: ${scores.scored} (${scores.covered}/${scores.uncensored} uncensored within interval, ${scores.scored - scores.uncensored} censored by grid return)`);
  say(`  simulator truth (never shown to the estimator): ${site.truth.trueCapacityAh.toFixed(1)} Ah`);

  // 3. Wait until UtilityCore (reference receiver) has acknowledged everything, then take its anchor.
  const deadline = Date.now() + 30_000;
  while (receiver.ackedThrough() < runtime.log.headSeq() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await bus.drain();
  }
  const anchor = receiver.anchor();
  if (!anchor) throw new Error("no off-device anchor received");
  say();
  say(`off-device anchor: seq ${anchor.seq}, hash ${anchor.hash.slice(0, 16)}... (held by the ingest receiver)`);

  // 4. Bundle, offline verification with the independently held public key, report.
  const bundle = await runtime.exportBundle();
  await runtime.stop();
  // The verifier uses the public key registered at commissioning, not the copy inside the bundle.
  const publicKeyPem = await readFile(key.publicKeyPath, "utf8");
  const genuine = verifyEvidenceBundle(bundle, { publicKeyPem, anchor });
  const summary = verificationSummary(genuine);
  await writeFile(path.join(outDir, "bundle.json"), JSON.stringify(bundle));
  await writeFile(path.join(outDir, "anchor.json"), JSON.stringify(anchor, null, 2));
  await writeFile(path.join(outDir, "report.html"), renderHealthReportHtml(bundle.report, summary));
  say();
  say(`REPORT  ${bundle.report.headline.text}`);
  say(`VERIFY  ${genuine.ok ? "VERIFIED" : "FAILED"}`);
  for (const line of summary.lines) say(`        - ${line}`);
  for (const finding of genuine.findings) say(`        [${finding.severity}] ${finding.code}`);

  // 5. Tampering.
  say();
  say("tampering checks (each must be detected):");
  let allDetected = true;
  const wrongKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  const cases = [
    ...Object.entries(TAMPER_CASES).map(([name, tamper]) => [name, tamper(bundle), { publicKeyPem, anchor }]),
    ["genuine bundle checked with the wrong public key", bundle, { publicKeyPem: wrongKey, anchor }]
  ];
  for (const [name, tampered, options] of cases) {
    const result = verifyEvidenceBundle(tampered, options);
    const codes = [...new Set(result.findings.filter((f) => f.severity === "fail").map((f) => f.code))];
    allDetected &&= !result.ok;
    say(`  ${result.ok ? "MISSED  " : "DETECTED"}  ${name.padEnd(54)} ${codes.join(", ")}`);
  }

  say();
  say("limitations:");
  for (const line of LIMITATIONS) say(`  - ${line}`);
  say();
  say(`outputs (SIMULATED): ${path.join(outDir, "report.html")}`);
  say(`                     ${path.join(outDir, "bundle.json")}, anchor.json, device.pub.pem`);
  say(`re-verify offline:   npm run verify:observe -- "${path.join(outDir, "bundle.json")}" --public-key "${path.join(outDir, "device.pub.pem")}" --anchor "${path.join(outDir, "anchor.json")}"`);
  exitCode = genuine.ok && allDetected ? 0 : 1;
  say(exitCode === 0 ? "DEMO PASSED" : "DEMO FAILED");
} finally {
  await rm(work, { recursive: true, force: true });
}
process.exit(exitCode);
