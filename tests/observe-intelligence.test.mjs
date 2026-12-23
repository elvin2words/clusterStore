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

// ------------------------------------------------- review regressions ----

/** Hand-built SIMULATED samples: 16s LFP, 100 Ah nameplate, one per minute. */
function handSamples(steps) {
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  return steps.map((step, i) => ({
    kind: "sample",
    seq: i + 1,
    sourceId: "hand",
    simulated: true,
    sampledAt: new Date(t0 + i * 60_000).toISOString(),
    recordedAt: new Date(t0 + i * 60_000).toISOString(),
    readings: [
      { signal: "battery_current_a", value: step.i, unit: "A", source: "device_reported", quality: "good" },
      { signal: "battery_voltage_v", value: step.v, unit: "V", source: "device_reported", quality: "good" },
      { signal: "battery_temperature_c", value: 25, unit: "C", source: "device_reported", quality: "good" },
      { signal: "grid_available", value: step.grid, unit: "bool", source: "device_reported", quality: "good" },
      { signal: "critical_load_power_w", value: step.i < 0 ? -step.i * step.v : 0, unit: "W", source: "device_reported", quality: "good" }
    ]
  }));
}
const repeat = (n, step) => Array.from({ length: n }, () => ({ ...step }));
/** Charge, taper to a full-charge reference, rest. */
const fullChargeThenRest = () => [
  ...repeat(30, { i: 30, v: 55.0, grid: true }),
  ...repeat(5, { i: 2, v: 55.6, grid: true }),
  ...repeat(10, { i: 0, v: 54.0, grid: true })
];

test("A transient low-voltage dip during continued discharge is not an empty point", () => {
  for (const variant of ["grid_returns", "load_pauses_later"]) {
    const steps = [
      ...fullChargeThenRest(),
      ...repeat(10, { i: -10, v: 52.0, grid: false }),
      { i: -10, v: 47.0, grid: false }, // one dip below 16 x 3.0 V
      ...repeat(30, { i: -10, v: 52.0, grid: false }),
      ...(variant === "load_pauses_later" ? repeat(3, { i: 0, v: 53.0, grid: false }) : []),
      ...repeat(5, { i: 0, v: 53.0, grid: true })
    ];
    const analyzer = new OutageAnalyzer({ profile: declaredProfile(100, 16, 60), draws: 300 });
    for (const record of handSamples(steps)) analyzer.ingest(record);
    analyzer.finalize();
    const events = analyzer.drainEvents().map((e) => e.event);
    assert.ok(!events.includes("battery_exhausted"), `${variant}: a dip is not an exhaustion`);
    const [assessment] = analyzer.capacityAssessments();
    assert.equal(assessment.endpoints.end, "unanchored", `${variant}: end endpoint`);
    assert.notEqual(assessment.status, "estimate", `${variant}: no full estimate from ~7 Ah of a 100 Ah battery`);
    assert.ok(assessment.reasons.includes("no_empty_reference"), `${variant}: reason code`);
  }
});

test("A real cutoff (loaded low voltage, then the load drops) is still the empty point", () => {
  const steps = [
    ...fullChargeThenRest(),
    ...repeat(40, { i: -10, v: 51.0, grid: false }),
    ...repeat(3, { i: -10, v: 47.5, grid: false }),
    ...repeat(5, { i: 0, v: 50.5, grid: false }),
    ...repeat(5, { i: 0, v: 52.0, grid: true })
  ];
  const analyzer = new OutageAnalyzer({ profile: declaredProfile(100, 16, 60), draws: 300 });
  for (const record of handSamples(steps)) analyzer.ingest(record);
  analyzer.finalize();
  assert.ok(analyzer.drainEvents().some((e) => e.event === "battery_exhausted"));
  const [assessment] = analyzer.capacityAssessments();
  assert.equal(assessment.endpoints.end, "low_voltage_cutoff");
  assert.equal(assessment.endpoints.start, "full_charge_tail");
});

test("An expired full-charge reference no longer pins samples in memory", () => {
  const profile = declaredProfile(100, 16, 60);
  const analyzer = new OutageAnalyzer({ profile, draws: 100 });
  const maxAgeMs = analyzer.validity.maxAnchorAgeS * 1000;
  const days = Math.ceil(maxAgeMs / 86_400_000) * 3; // three times the reference lifetime
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  let seq = 0;
  const feed = (minute, i, v) => {
    seq += 1;
    analyzer.ingest({
      kind: "sample", seq, sourceId: "hand", simulated: true,
      sampledAt: new Date(t0 + minute * 60_000).toISOString(),
      recordedAt: new Date(t0 + minute * 60_000).toISOString(),
      readings: [
        { signal: "battery_current_a", value: i, unit: "A", source: "device_reported", quality: "good" },
        { signal: "battery_voltage_v", value: v, unit: "V", source: "device_reported", quality: "good" },
        { signal: "grid_available", value: true, unit: "bool", source: "device_reported", quality: "good" }
      ]
    });
  };
  let minute = 0;
  for (const step of fullChargeThenRest()) feed(minute++, step.i, step.v);
  assert.ok(analyzer.summary().fullChargeReference, "reference recorded");
  // Days of grid-on samples with small cycling and no further full charge, 10 min apart.
  const end = minute + days * 1440;
  for (; minute < end; minute += 10) feed(minute, minute % 20 === 0 ? 3 : -3, 53.0);
  const retainedSpanMs = analyzer.buffer.at(-1).t - analyzer.buffer[0].t;
  assert.ok(
    retainedSpanMs <= maxAgeMs + 2 * 3_600_000 + 600_000,
    `retained ${(retainedSpanMs / 86_400_000).toFixed(1)} days; bound is the reference lifetime plus 2 h`
  );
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
