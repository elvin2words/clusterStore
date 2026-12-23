/**
 * Milestone 3 acceptance harness. This is the ONLY module that sees both the
 * simulator's ground truth and the estimator's output; the estimator never
 * receives truth, and the simulator never imports estimator code.
 */
import {
  CAPACITY_SCENARIOS,
  SCENARIO_EXPECTATION,
  simulateCapacityScenario,
  simulateSite,
  simRng,
  type CapacityScenario,
  type SimSiteResult
} from "../sim/lfp-site-simulator.ts";
import { OutageAnalyzer } from "../intelligence/outage-analyzer.ts";
import type { BatteryEvidenceProfile, CapacityAssessment } from "../intelligence/capacity.ts";
import type { LogRecord, SourceSnapshot } from "../types.ts";

/** What the installer would declare: nameplate facts and the sensor's datasheet accuracy. */
export function declaredProfile(nominalAh: number, seriesCells: number, samplePeriodS: number): BatteryEvidenceProfile {
  return {
    assetId: "sim-battery",
    chemistry: "LFP",
    seriesCells,
    nominalCapacityAh: nominalAh,
    samplePeriodS,
    currentSensor: { gainErrorPct: 1.2, offsetA: 0.3, provenance: "SIMULATED sensor spec (max error)" }
  };
}

export function toRecords(snapshots: SourceSnapshot[]): LogRecord[] {
  return snapshots.map((snapshot, index) => ({
    kind: "sample" as const,
    ...snapshot,
    seq: index + 1,
    recordedAt: snapshot.sampledAt
  }));
}

export function analyse(result: SimSiteResult, profile: BatteryEvidenceProfile, draws = 2000): OutageAnalyzer {
  const analyzer = new OutageAnalyzer({ profile, draws });
  for (const record of toRecords(result.snapshots)) {
    analyzer.ingest(record);
  }
  analyzer.finalize();
  return analyzer;
}

export interface RunResult {
  scenario: CapacityScenario;
  seed: number;
  expected: "estimate" | "lower_bound" | "refuse";
  status: CapacityAssessment["status"];
  trueCapacityAh: number;
  interval?: { p05: number; p50: number; p95: number };
  lowerBound?: number;
  covered?: boolean;
  outcome: "pass" | "fail";
  failure?: string;
  reasons: string[];
}

export function runCapacityScenario(scenario: CapacityScenario, seed: number, draws = 2000): RunResult {
  const run = simulateCapacityScenario(scenario, seed);
  const analyzer = analyse(run, declaredProfile(run.nominalAh, run.seriesCells, 15), draws);
  const assessment = analyzer.capacityAssessments()[0];
  const expected = SCENARIO_EXPECTATION[scenario];
  const truth = run.truth.trueCapacityAh;
  const base = {
    scenario,
    seed,
    expected,
    trueCapacityAh: Math.round(truth * 100) / 100,
    reasons: assessment?.reasons ?? ["no_assessment"]
  };
  if (!assessment) {
    return { ...base, status: "insufficient_evidence", outcome: expected === "refuse" ? "pass" : "fail", failure: "no outage detected" };
  }
  const status = assessment.status;
  if (status === "estimate") {
    const interval = assessment.capacityAh!;
    const covered = interval.p05 <= truth && truth <= interval.p95;
    if (expected === "refuse") {
      return { ...base, status, interval, covered, outcome: "fail", failure: "estimate issued for an invalid test" };
    }
    // An estimate where only a bound was justified is a failure even if it happens to cover.
    if (expected === "lower_bound") {
      return { ...base, status, interval, covered, outcome: "fail", failure: "point estimate without an empty reference" };
    }
    return { ...base, status, interval, covered, outcome: covered ? "pass" : "fail", failure: covered ? undefined : "interval missed truth" };
  }
  if (status === "lower_bound") {
    const lowerBound = assessment.capacityAtLeastAh!;
    const valid = lowerBound <= truth;
    if (expected === "refuse") {
      return { ...base, status, lowerBound, outcome: "fail", failure: "bound issued for an invalid test" };
    }
    return {
      ...base,
      status,
      lowerBound,
      covered: valid,
      outcome: valid ? (expected === "lower_bound" ? "pass" : "fail") : "fail",
      failure: !valid ? "lower bound above truth" : expected === "estimate" ? "downgraded to a bound (conservative)" : undefined
    };
  }
  return {
    ...base,
    status,
    outcome: expected === "refuse" ? "pass" : "fail",
    failure: expected === "refuse" ? undefined : "refused a valid test (conservative)"
  };
}

export interface ScenarioReport {
  scenario: CapacityScenario;
  expected: string;
  runs: number;
  passed: number;
  estimates: number;
  covered: number;
  failures: Record<string, number>;
}

export interface CapacityValidationReport {
  simulated: true;
  totalRuns: number;
  estimates: number;
  estimatesCovered: number;
  coverage: number;
  invalidTestsGivenEstimates: number;
  invalidTestsGivenBounds: number;
  boundsAboveTruth: number;
  conservativeDowngrades: number;
  byScenario: ScenarioReport[];
  runs: RunResult[];
}

export function runCapacityValidation(seedsPerScenario = 24, draws = 2000): CapacityValidationReport {
  const runs: RunResult[] = [];
  for (const scenario of CAPACITY_SCENARIOS) {
    for (let seed = 1; seed <= seedsPerScenario; seed += 1) {
      runs.push(runCapacityScenario(scenario, seed, draws));
    }
  }
  const estimates = runs.filter((r) => r.status === "estimate" && r.expected === "estimate");
  const byScenario = CAPACITY_SCENARIOS.map((scenario) => {
    const scenarioRuns = runs.filter((r) => r.scenario === scenario);
    const failures: Record<string, number> = {};
    for (const run of scenarioRuns) {
      if (run.failure) failures[run.failure] = (failures[run.failure] ?? 0) + 1;
    }
    return {
      scenario,
      expected: SCENARIO_EXPECTATION[scenario],
      runs: scenarioRuns.length,
      passed: scenarioRuns.filter((r) => r.outcome === "pass").length,
      estimates: scenarioRuns.filter((r) => r.status === "estimate").length,
      covered: scenarioRuns.filter((r) => r.status === "estimate" && r.covered).length,
      failures
    };
  });
  return {
    simulated: true,
    totalRuns: runs.length,
    estimates: estimates.length,
    estimatesCovered: estimates.filter((r) => r.covered).length,
    coverage: estimates.length ? estimates.filter((r) => r.covered).length / estimates.length : 0,
    invalidTestsGivenEstimates: runs.filter((r) => r.expected === "refuse" && r.status === "estimate").length,
    invalidTestsGivenBounds: runs.filter((r) => r.expected === "refuse" && r.status === "lower_bound").length,
    boundsAboveTruth: runs.filter((r) => r.status === "lower_bound" && r.covered === false).length,
    conservativeDowngrades: runs.filter((r) => r.expected === "estimate" && r.status !== "estimate").length,
    byScenario,
    runs
  };
}

// --------------------------------------------------- autonomy scoring ----

export interface AutonomyValidationReport {
  simulated: true;
  runs: number;
  scored: number;
  covered: number;
  coverage: number;
  missedHigh: number;
  missedLow: number;
  medianAbsErrorPct: number;
}

/**
 * Two outages to empty: the first measures capacity, then forecasts made
 * during the second are scored against when the battery actually ran out.
 */
export function runAutonomyValidation(seeds = 40, draws = 2000): AutonomyValidationReport {
  let scored = 0;
  let covered = 0;
  let missedHigh = 0;
  let missedLow = 0;
  const errors: number[] = [];
  for (let seed = 1; seed <= seeds; seed += 1) {
    const rng = simRng(seed * 15_485_863);
    const nominalAh = [100, 150, 200][Math.floor(rng() * 3)]!;
    const battery = { seriesCells: 16, nominalAh, stateOfHealth: 0.7 + 0.3 * rng(), temperatureC: 18 + 14 * rng() };
    const cRate = 0.08 + 0.17 * rng();
    const result = simulateSite({
      seed,
      battery,
      startAt: new Date(Date.UTC(2026, 3, 1) + Math.round(rng() * 86_400_000)).toISOString(),
      samplePeriodS: 15,
      initialSoc: 0.3 + 0.3 * rng(),
      chargeCRate: 0.3,
      cvCellVoltage: 3.55,
      tailCRate: 0.05,
      cutoffCellVoltage: 2.85 + 0.1 * rng(),
      loadBaseW: cRate * nominalAh * 51.2,
      pvPeakW: 0,
      inverterEfficiency: 0.92 + 0.04 * rng(),
      phases: [
        { kind: "grid", maxDurationS: 24 * 3600, charge: "to_full", restAfterS: 3600 },
        { kind: "outage", maxDurationS: 72 * 3600, tailAfterExhaustionS: 1800 },
        { kind: "grid", maxDurationS: 30 * 3600, charge: "to_full", restAfterS: (2 + 6 * rng()) * 3600 },
        { kind: "outage", maxDurationS: 72 * 3600, tailAfterExhaustionS: 1800 },
        { kind: "grid", maxDurationS: 600, charge: "none" }
      ]
    });
    const analyzer = analyse(result, declaredProfile(nominalAh, 16, 15), draws);
    const second = analyzer.outageHistory()[1];
    for (const score of second?.forecastsScored ?? []) {
      if (score.censored) continue;
      scored += 1;
      if (score.verdict === "covered") covered += 1;
      if (score.verdict === "missed_high") missedHigh += 1;
      if (score.verdict === "missed_low") missedLow += 1;
      if (score.actualHours > 0.5) {
        errors.push(Math.abs(score.interval.p50 - score.actualHours) / score.actualHours);
      }
    }
  }
  errors.sort((a, b) => a - b);
  return {
    simulated: true,
    runs: seeds,
    scored,
    covered,
    coverage: scored ? covered / scored : 0,
    missedHigh,
    missedLow,
    medianAbsErrorPct: errors.length ? Math.round(errors[Math.floor(errors.length / 2)]! * 1000) / 10 : 0
  };
}
