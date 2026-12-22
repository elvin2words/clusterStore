// Milestone 4: Battery Proof. All data here is SIMULATED.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { appendFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Ed25519RecordSealer,
  GENESIS_HASH,
  LIMITATIONS,
  ObserveRuntime,
  ReferenceIngestReceiver,
  ReplaySource,
  SampleLog,
  generateDeviceKey,
  renderHealthReportHtml,
  verificationSummary,
  verifyChain,
  verifyEvidenceBundle
} from "../services/observe/src/index.ts";
import { LoopbackBus } from "../services/observe/src/uplink/loopback.ts";
import { simulateSite } from "../services/observe/src/sim/lfp-site-simulator.ts";
import { declaredProfile } from "../services/observe/src/validation/capacity-validation.ts";
import {
  editMeasurement,
  editReport,
  forgeWithOtherKey,
  removeRecord,
  reorderRecords,
  truncateTail
} from "../services/observe/src/validation/tamper.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const scratch = (prefix) => mkdtemp(path.join(tmpdir(), `cs-observe-proof-${prefix}-`));

function site(phases, seed = 7) {
  return simulateSite({
    seed,
    battery: { seriesCells: 16, nominalAh: 100, stateOfHealth: 0.9, temperatureC: 25 },
    startAt: "2026-06-01T06:00:00.000Z",
    samplePeriodS: 60,
    initialSoc: 0.6,
    chargeCRate: 0.4,
    cvCellVoltage: 3.55,
    tailCRate: 0.05,
    cutoffCellVoltage: 2.9,
    loadBaseW: 0.3 * 100 * 51.2,
    pvPeakW: 0,
    inverterEfficiency: 0.94,
    phases
  });
}

const FULL_TO_EMPTY = [
  { kind: "grid", maxDurationS: 12 * 3600, charge: "to_full", restAfterS: 1800 },
  { kind: "outage", maxDurationS: 24 * 3600, tailAfterExhaustionS: 1200 },
  { kind: "grid", maxDurationS: 1800, charge: "none" }
];

/** Runs a sealed runtime over the snapshots (optionally in two process lifetimes). */
async function sealedRun({ snapshots, splitAt, dir, keyPath, bus, receiver }) {
  const config = {
    profile: "observe",
    siteId: "proof-site",
    deviceId: "obs-proof",
    sampleIntervalMs: 60_000,
    sources: [{ kind: "replay", id: "replay", path: "unused" }],
    log: { directory: path.join(dir, "log"), fsync: false },
    cursorPath: path.join(dir, "cursor.json"),
    battery: declaredProfile(100, 16, 60),
    evidence: { privateKeyPath: keyPath }
  };
  const parts = splitAt === undefined ? [snapshots] : [snapshots.slice(0, splitAt), snapshots.slice(splitAt)];
  let runtime;
  for (const [index, part] of parts.entries()) {
    runtime = new ObserveRuntime({
      config,
      sources: [new ReplaySource("replay", part)],
      transport: bus?.endpoint()
    });
    await runtime.start({ schedule: false });
    while (!runtime.replayFinished()) await runtime.runCycle();
    if (index < parts.length - 1) await runtime.stop();
  }
  if (receiver) {
    const deadline = Date.now() + 10_000;
    while (receiver.ackedThrough() < runtime.log.headSeq() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await bus.drain();
    }
  }
  const bundle = await runtime.exportBundle();
  await runtime.stop();
  return bundle;
}

let shared;
async function fixture() {
  if (shared) return shared;
  const dir = await scratch("fixture");
  const key = await generateDeviceKey(path.join(dir, "key"));
  const bus = new LoopbackBus();
  const receiver = new ReferenceIngestReceiver({ siteId: "proof-site", deviceId: "obs-proof", transport: bus.endpoint() });
  await receiver.start();
  const bundle = await sealedRun({ snapshots: site(FULL_TO_EMPTY).snapshots, dir, keyPath: key.privateKeyPath, bus, receiver });
  shared = { dir, key, bundle, anchor: receiver.anchor(), publicKeyPem: await readFile(key.publicKeyPath, "utf8") };
  return shared;
}

test("Device keys are refused inside a git work tree and never overwritten", async () => {
  await assert.rejects(generateDeviceKey(path.join(repoRoot, "services", "observe")), /inside a git work tree/);
  const dir = await scratch("key");
  try {
    const key = await generateDeviceKey(dir);
    await assert.rejects(generateDeviceKey(dir), /refusing to overwrite/);
    const inRepo = path.join(repoRoot, "services", "observe", "device.key.pem");
    await assert.rejects(Ed25519RecordSealer.fromFile("d", inRepo), /inside a git work tree/);
    const sealer = await Ed25519RecordSealer.fromFile("d", key.privateKeyPath);
    assert.equal(sealer.keyId, key.keyId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Every record is sealed in the same line, and the chain continues across a torn tail and reopen", async () => {
  const dir = await scratch("chain");
  try {
    const key = await generateDeviceKey(path.join(dir, "key"));
    const sealer = await Ed25519RecordSealer.fromFile("dev-1", key.privateKeyPath);
    const options = { directory: path.join(dir, "log"), sealer };
    let log = await SampleLog.open(options);
    for (let i = 0; i < 5; i += 1) await log.append({ kind: "event", event: "e", at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() });
    await log.close();
    const [segment] = (await readdir(options.directory)).filter((f) => f.startsWith("seg-"));
    await appendFile(path.join(options.directory, segment), '0badc0de {"kind":"event","seq":6'); // torn write
    log = await SampleLog.open(options);
    assert.ok(log.recovery.truncatedBytes > 0);
    const next = await log.append({ kind: "event", event: "after-restart", at: "2026-01-01T01:00:00.000Z" });
    assert.equal(next.seq, 6);
    const records = await log.read(1, 100);
    await log.close();
    assert.equal(records[0].seal.prev, GENESIS_HASH);
    assert.equal(next.seal.prev, records[4].seal.hash, "chain continues from the last surviving record");
    const result = verifyChain(records, { deviceId: "dev-1", publicKeyPem: sealer.publicKeyPem });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
    assert.equal(result.startsAtGenesis, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Genuine bundle verifies offline with an independent key and the off-device anchor", async () => {
  const { bundle, anchor, publicKeyPem } = await fixture();
  assert.equal(bundle.simulated, true);
  assert.ok(anchor && anchor.seq === bundle.records.at(-1).seq, "receiver anchored the device's head");
  const result = verifyEvidenceBundle(bundle, { publicKeyPem, anchor });
  assert.equal(result.ok, true, JSON.stringify(result.findings));
  assert.equal(result.chain.anchorChecked, true);
  assert.equal(result.reportMatches, true);
  assert.ok(result.analysis.reproduced >= 1);
  assert.equal(result.analysis.mismatched + result.analysis.notReproduced, 0);
  assert.equal(result.findings.length, 0);
});

test("Verifier detects edited, removed and reordered records, an edited report, truncation and wrong or substituted keys", async () => {
  const { bundle, anchor, publicKeyPem } = await fixture();
  const otherKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  const cases = [
    ["edited measurement", editMeasurement(bundle), { publicKeyPem, anchor }, ["hash_mismatch"]],
    ["removed record", removeRecord(bundle), { publicKeyPem, anchor }, ["chain_break", "sequence_gap"]],
    ["reordered records", reorderRecords(bundle), { publicKeyPem, anchor }, ["chain_break", "sequence_not_increasing"]],
    ["edited report", editReport(bundle), { publicKeyPem, anchor }, ["report_mismatch"]],
    ["truncated tail", truncateTail(bundle), { publicKeyPem, anchor }, ["truncated_before_anchor"]],
    ["wrong key", bundle, { publicKeyPem: otherKey, anchor }, ["bad_signature", "unknown_key"]],
    ["forged with another key", forgeWithOtherKey(bundle), { publicKeyPem, anchor }, ["bad_signature", "anchor_hash_mismatch"]]
  ];
  for (const [name, tampered, options, expectedCodes] of cases) {
    const result = verifyEvidenceBundle(tampered, options);
    assert.equal(result.ok, false, `${name} must fail verification`);
    const codes = result.findings.filter((f) => f.severity === "fail").map((f) => f.code);
    for (const code of expectedCodes) assert.ok(codes.includes(code), `${name}: expected ${code}, got ${codes.join(",")}`);
  }
  // Truncation is only detectable with the anchor: say so rather than pass silently.
  const noAnchor = verifyEvidenceBundle(truncateTail(bundle), { publicKeyPem });
  assert.equal(noAnchor.ok, true);
  assert.ok(noAnchor.findings.some((f) => f.code === "no_anchor" && f.severity === "warn"));
  // A forgery that brings its own key is only caught with an independent key.
  const selfKeyed = verifyEvidenceBundle(forgeWithOtherKey(bundle), {});
  assert.ok(selfKeyed.findings.some((f) => f.code === "public_key_from_bundle" && f.severity === "warn"));
});

test("Health report: plain claims, each traceable to a sealed record, with SIMULATED and the limitations stated", async () => {
  const { bundle, anchor, publicKeyPem } = await fixture();
  const report = bundle.report;
  assert.equal(report.headline.status, "measured");
  assert.match(report.headline.text, /90% confident/);
  const bySeq = new Map(bundle.records.map((r) => [r.seq, r]));
  assert.equal(bySeq.get(report.headline.evidenceSeq).event, "intelligence.capacity_assessed");
  for (const item of report.trend) assert.equal(bySeq.get(item.evidenceSeq).event, "intelligence.capacity_assessed");
  assert.equal(bySeq.get(report.battery.evidenceSeq).event, "evidence.battery_profile");
  assert.ok(report.limitations[0].includes("SIMULATED"));
  assert.ok(report.limitations.some((l) => l.includes("not altered after this device recorded them") && l.includes("does not prove that the sensors were accurate") && l.includes("future life")));
  assert.deepEqual(report.limitations.slice(1), LIMITATIONS);
  const html = renderHealthReportHtml(report, verificationSummary(verifyEvidenceBundle(bundle, { publicKeyPem, anchor })));
  assert.match(html, /SIMULATED DATA/);
  assert.match(html, /Verified/);
  assert.ok(!/<script|https?:\/\//i.test(html), "report is self-contained and static");
});

test("Analysis is reproducible from sealed measurements across a device restart", async () => {
  const dir = await scratch("restart");
  try {
    const key = await generateDeviceKey(path.join(dir, "key"));
    const snapshots = site(FULL_TO_EMPTY, 9).snapshots;
    // Restart before the outage begins: the new process must still assess it.
    const outageStart = snapshots.findIndex((s) => s.readings.some((r) => r.signal === "grid_available" && r.value === false));
    const bundle = await sealedRun({ snapshots, splitAt: outageStart - 30, dir, keyPath: key.privateKeyPath });
    const starts = bundle.records.filter((r) => r.kind === "event" && r.event === "observer_started").length;
    assert.equal(starts, 2);
    const result = verifyEvidenceBundle(bundle, { publicKeyPem: await readFile(key.publicKeyPath, "utf8") });
    assert.equal(result.chain.ok, true, JSON.stringify(result.chain.findings));
    assert.ok(result.analysis.reproduced >= 1);
    assert.equal(result.analysis.mismatched + result.analysis.notReproduced, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------- runner ----

let failures = 0;
try {
  for (const { name, fn } of tests) {
    const started = Date.now();
    try {
      await fn();
      console.log(`PASS ${name} (${Date.now() - started} ms)`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL ${name}`);
      console.error(error);
    }
  }
} finally {
  if (shared) await rm(shared.dir, { recursive: true, force: true });
}
if (failures > 0) {
  process.exitCode = 1;
}
