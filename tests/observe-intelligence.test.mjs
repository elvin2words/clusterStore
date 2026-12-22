// Milestone 3: outage intelligence. All data here is SIMULATED.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ObserveRuntime, OutageAnalyzer, ReplaySource } from "../services/observe/src/index.ts";
import { simulateCapacityScenario, simulateSite } from "../services/observe/src/sim/lfp-site-simulator.ts";
import {
  declaredProfile,
  runAutonomyValidation,
  runCapacityValidation,
  toRecords
} from "../services/observe/src/validation/capacity-validation.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const observeSrc = path.join(here, "..", "services", "observe", "src");
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

async function importsOf(file) {
  const text = await readFile(file, "utf8");
  return [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
}

test("Simulator and estimator are independent: neither imports the other", async () => {
  const simFiles = (await readdir(path.join(observeSrc, "sim"))).map((f) => path.join(observeSrc, "sim", f));
  const intelFiles = (await readdir(path.join(observeSrc, "intelligence"))).map((f) => path.join(observeSrc, "intelligence", f));
  for (const file of simFiles) {
    for (const spec of await importsOf(file)) {
      assert.ok(!/intelligence|validation/.test(spec), `${path.basename(file)} imports ${spec}`);
    }
  }
  for (const file of intelFiles) {
    for (const spec of await importsOf(file)) {
      assert.ok(!/\/sim\/|validation/.test(spec), `${path.basename(file)} imports ${spec}`);
    }
  }
  const index = await readFile(path.join(observeSrc, "index.ts"), "utf8");
  assert.ok(!/sim\/|validation\//.test(index), "the public index must not export simulator or truth code");
});

test("Capacity: >=200 seeded runs, nominal 90% intervals cover truth >=85%, invalid tests refused", () => {
  const report = runCapacityValidation(24, 1000);
  console.log("  scenario                   expect       runs pass  est  covered  failures");
  for (const s of report.byScenario) {
    console.log(
      `  ${s.scenario.padEnd(26)} ${s.expected.padEnd(12)} ${String(s.runs).padStart(4)} ${String(s.passed).padStart(4)} ${String(s.estimates).padStart(4)} ${String(s.covered).padStart(8)}  ${JSON.stringify(s.failures)}`
    );
  }
  console.log(`  coverage ${report.estimatesCovered}/${report.estimates} = ${(report.coverage * 100).toFixed(1)}% (SIMULATED)`);
  assert.ok(report.totalRuns >= 200);
  assert.ok(report.estimates >= 100, "most valid tests must produce an estimate");
  assert.ok(report.coverage >= 0.85, `coverage ${report.coverage}`);
  assert.equal(report.invalidTestsGivenEstimates, 0);
  assert.equal(report.invalidTestsGivenBounds, 0);
  assert.equal(report.boundsAboveTruth, 0);
  for (const scenario of ["partial_to_partial", "heavy_missing_data", "stuck_current_sensor"]) {
    const s = report.byScenario.find((x) => x.scenario === scenario);
    assert.equal(s.passed, s.runs, `${scenario} must always be refused`);
  }
});

test("Autonomy forecasts are scored against when the battery actually ran out", () => {
  const report = runAutonomyValidation(12, 1000);
  console.log(`  autonomy: ${report.covered}/${report.scored} covered, median |p50 error| ${report.medianAbsErrorPct}% (SIMULATED)`);
  assert.ok(report.scored >= 12);
  assert.ok(report.coverage >= 0.85, `coverage ${report.coverage}`);
});

test("BMS-reported SoC has no influence on any estimate", () => {
  const run = simulateCapacityScenario("full_to_empty", 3);
  const profile = declaredProfile(run.nominalAh, 16, 15);
  const assess = (records) => {
    const analyzer = new OutageAnalyzer({ profile, draws: 500 });
    for (const record of records) analyzer.ingest(record);
    analyzer.finalize();
    const assessments = analyzer.capacityAssessments();
    assert.equal(assessments.length, 1);
    assert.equal(assessments[0].status, "estimate");
    return JSON.stringify(assessments);
  };
  const honest = toRecords(run.snapshots);
  const lying = honest.map((record) => ({
    ...record,
    readings: record.readings.map((r) => (r.signal === "battery_soc_pct" ? { ...r, value: 100 } : r))
  }));
  assert.equal(assess(lying), assess(honest));
});

test("Without a full-charge reference, autonomy and capacity report insufficient evidence with reasons", () => {
  const run = simulateCapacityScenario("partial_to_partial", 5);
  const analyzer = new OutageAnalyzer({ profile: declaredProfile(run.nominalAh, 16, 15), draws: 500 });
  let duringOutage;
  for (const record of toRecords(run.snapshots)) {
    analyzer.ingest(record);
    if (!duringOutage && analyzer.summary().currentOutage) duringOutage = analyzer.summary().autonomy;
  }
  analyzer.finalize();
  assert.equal(duringOutage.status, "insufficient_evidence");
  assert.ok(duringOutage.reasons.includes("no_full_charge_reference"));
  const [assessment] = analyzer.capacityAssessments();
  assert.equal(assessment.status, "insufficient_evidence");
  assert.ok(assessment.reasons.includes("no_full_charge_reference"));
  assert.ok(assessment.reasons.includes("discharge_too_shallow"));
  const recommendation = analyzer.shadowRecommendations().find((r) => r.code === "full_charge_for_capacity_test");
  assert.ok(recommendation, "Observe should (shadow-)advise a full charge so the next outage can be measured");
});

test("Runtime replay: forecasts during the outage, assessment and shadow advice become evidence records", async () => {
  const result = simulateSite({
    seed: 11,
    battery: { seriesCells: 16, nominalAh: 100, stateOfHealth: 0.85, temperatureC: 25 },
    startAt: "2026-05-01T08:00:00.000Z",
    samplePeriodS: 60,
    initialSoc: 0.7,
    chargeCRate: 0.4,
    cvCellVoltage: 3.55,
    tailCRate: 0.05,
    cutoffCellVoltage: 2.9,
    loadBaseW: 0.3 * 100 * 51.2,
    pvPeakW: 0,
    inverterEfficiency: 0.94,
    phases: [
      { kind: "grid", maxDurationS: 12 * 3600, charge: "to_full", restAfterS: 1800 },
      { kind: "outage", maxDurationS: 24 * 3600, tailAfterExhaustionS: 1200 },
      { kind: "grid", maxDurationS: 1200, charge: "none" }
    ]
  });
  const dir = await mkdtemp(path.join(tmpdir(), "cs-observe-intel-"));
  try {
    const runtime = new ObserveRuntime({
      config: {
        profile: "observe",
        siteId: "sim-site",
        deviceId: "obs-sim",
        sampleIntervalMs: 60_000,
        sources: [{ kind: "replay", id: "replay", path: "unused" }],
        log: { directory: path.join(dir, "log"), fsync: false },
        cursorPath: path.join(dir, "cursor.json"),
        battery: declaredProfile(100, 16, 60)
      },
      sources: [new ReplaySource("replay", result.snapshots)]
    });
    await runtime.start({ schedule: false });
    let outageForecast;
    while (!runtime.replayFinished()) {
      await runtime.runCycle();
      const state = runtime.state();
      if (!outageForecast && state.outage === "outage" && state.intelligence.autonomy.status === "estimate") {
        outageForecast = state.intelligence.autonomy;
      }
    }
    assert.ok(outageForecast, "a forecast with an interval must be shown during the outage");
    assert.ok(outageForecast.p05Hours <= outageForecast.p50Hours && outageForecast.p50Hours <= outageForecast.p95Hours);

    const records = await runtime.log.read(1, 100_000);
    const events = records.filter((r) => r.kind === "event").map((r) => r.event);
    for (const expected of [
      "intelligence.full_charge_reference",
      "intelligence.outage_started",
      "intelligence.autonomy_forecast",
      "intelligence.battery_exhausted",
      "intelligence.outage_ended",
      "intelligence.capacity_assessed",
      "intelligence.forecast_scored",
      "intelligence.shadow_recommendation",
      "intelligence.shadow_recommendation_outcome"
    ]) {
      assert.ok(events.includes(expected), `missing ${expected}`);
    }
    const assessed = records.find((r) => r.event === "intelligence.capacity_assessed");
    assert.equal(assessed.detail.status, "estimate");
    assert.equal(assessed.detail.simulated, true);
    const truth = result.truth.trueCapacityAh;
    assert.ok(assessed.detail.capacityAh.p05 <= truth && truth <= assessed.detail.capacityAh.p95, "this run's interval covers truth");
    const shed = records.find((r) => r.event === "intelligence.shadow_recommendation" && r.detail.code === "shed_noncritical_load");
    assert.equal(shed.detail.mode, "shadow_not_actioned");
    const outcome = records.find((r) => r.event === "intelligence.shadow_recommendation_outcome" && r.detail.id === shed.detail.id);
    assert.equal(outcome.detail.result, "battery_exhausted_during_outage");
    assert.equal(runtime.state().intelligence.capacity.status, "estimate");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------- runner ----

let failures = 0;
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
if (failures > 0) {
  process.exitCode = 1;
}
