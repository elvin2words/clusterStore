/**
 * Usable-capacity assessment from one observed discharge window.
 *
 * Method (transparent physics, no ML):
 *   capacity = (charge delivered between two trusted endpoints)
 *              / (SoC at start - SoC at end)
 *
 * - Charge delivered: coulomb count of MEASURED pack current (trapezoid),
 *   with the declared sensor gain and offset errors and gap interpolation
 *   error propagated by Monte Carlo.
 * - Endpoints: only physically recognisable states count. A "full" anchor
 *   is the CV charge tail: high voltage while the charge current tapers below
 *   a tail current. An "empty" anchor is the loaded voltage reaching the low
 *   cutoff when the inverter stops. BMS-reported SoC is never used: it is
 *   itself an estimate that drifts.
 * - LFP voltage is flat across most of the SoC range, so a discharge that
 *   does not reach a recognisable end can only support a LOWER BOUND
 *   (capacity >= charge delivered). A shallow or unclean test returns
 *   insufficient_evidence with reason codes.
 */
export interface BatteryEvidenceProfile {
  assetId: string;
  chemistry: "LFP";
  seriesCells: number;
  nominalCapacityAh: number;
  /** Nominal sample period of the source, seconds. */
  samplePeriodS: number;
  currentSensor: {
    /** Declared gain accuracy, +/- percent (from datasheet or calibration). */
    gainErrorPct: number;
    /** Declared offset accuracy, +/- amps. */
    offsetA: number;
    provenance: string;
  };
  anchors?: Partial<AnchorRules>;
  validity?: Partial<ValidityRules>;
}

export interface AnchorRules {
  fullCellVoltage: number;
  fullTailCRate: number;
  fullSocRange: [number, number];
  emptyCellVoltageUnderLoad: number;
  emptySocRange: [number, number];
}

export interface ValidityRules {
  maxGapS: number;
  minCoverage: number;
  /** A lower bound is only reported if at least this fraction of nameplate was delivered. */
  minBoundDepthOfNominal: number;
  /** Identical current readings in a row (while voltage moves) that mean a frozen sensor. */
  stuckRunSamples: number;
  activityThresholdCRate: number;
  maxAnchorAgeS: number;
}

export const DEFAULT_LFP_ANCHORS: AnchorRules = {
  fullCellVoltage: 3.45,
  fullTailCRate: 0.07,
  fullSocRange: [0.97, 1.0],
  emptyCellVoltageUnderLoad: 3.0,
  emptySocRange: [0, 0.05]
};

export const DEFAULT_VALIDITY: ValidityRules = {
  maxGapS: 600,
  minCoverage: 0.9,
  minBoundDepthOfNominal: 0.5,
  stuckRunSamples: 60,
  activityThresholdCRate: 0.01,
  maxAnchorAgeS: 7 * 86_400
};

export interface WindowSample {
  t: number; // epoch ms
  currentA: number; // + charge, - discharge
  voltageV?: number;
  temperatureC?: number;
}

export interface Interval {
  p05: number;
  p50: number;
  p95: number;
}

export type CapacityStatus = "estimate" | "lower_bound" | "insufficient_evidence";

export interface CapacityAssessment {
  status: CapacityStatus;
  assetId: string;
  method: "coulomb_count_between_anchors" | "delivered_charge_lower_bound" | "none";
  windowStart: string;
  windowEnd: string;
  endpoints: { start: "full_charge_tail" | "unanchored"; end: "low_voltage_cutoff" | "unanchored" };
  nominalCapacityAh: number;
  capacityAh?: Interval;
  /** One-sided 95 %: capacity is at least this. */
  capacityAtLeastAh?: number;
  usableEnergyKwh?: Interval;
  relativeToNameplatePct?: Interval;
  deliveredAh: Interval;
  conditions: {
    meanTemperatureC?: number;
    minTemperatureC?: number;
    maxTemperatureC?: number;
    meanDischargeCRate?: number;
    meanDischargeVoltageV?: number;
    durationH: number;
  };
  coverage: { fraction: number; longestGapS: number; gapCount: number };
  /** Why the result is what it is. Blocking codes make it insufficient_evidence. */
  reasons: string[];
  uncertaintySources: { currentGainPct: number; currentOffsetA: number; sensorProvenance: string };
}

export function anchorRules(profile: BatteryEvidenceProfile): AnchorRules {
  return { ...DEFAULT_LFP_ANCHORS, ...profile.anchors };
}

export function validityRules(profile: BatteryEvidenceProfile): ValidityRules {
  return { ...DEFAULT_VALIDITY, ...profile.validity };
}

/** Small deterministic PRNG (estimator-side; deliberately not shared with the simulator). */
export function estimatorRng(seedText: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seedText.length; i += 1) {
    h = Math.imul(h ^ seedText.charCodeAt(i), 16777619);
  }
  let state = h >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 4294967296;
  };
}

/**
 * SoC span between a full and an empty anchor. Drawn uniformly over its whole
 * feasible range rather than as two independent endpoint errors: nothing
 * justifies assuming the two errors partly cancel, and assuming so made the
 * interval too narrow at the optimistic end.
 */
export function drawSocSpan(anchors: AnchorRules, rng: () => number): number {
  const low = anchors.fullSocRange[0] - anchors.emptySocRange[1];
  const high = anchors.fullSocRange[1] - anchors.emptySocRange[0];
  return low + rng() * (high - low);
}

export function percentiles(values: number[]): Interval {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))]!;
  return { p05: at(0.05), p50: at(0.5), p95: at(0.95) };
}

const round = (value: number, digits = 3): number => Math.round(value * 10 ** digits) / 10 ** digits;
const roundInterval = (interval: Interval, digits = 3): Interval => ({
  p05: round(interval.p05, digits),
  p50: round(interval.p50, digits),
  p95: round(interval.p95, digits)
});

export function assessCapacityWindow(
  samples: WindowSample[],
  endpoints: CapacityAssessment["endpoints"],
  profile: BatteryEvidenceProfile,
  options: { draws?: number; extraReasons?: string[] } = {}
): CapacityAssessment {
  const anchors = anchorRules(profile);
  const validity = validityRules(profile);
  const reasons = new Set<string>(["bms_soc_not_used", ...(options.extraReasons ?? [])]);
  const blocking = new Set<string>();
  const nominal = profile.nominalCapacityAh;
  const first = samples[0];
  const last = samples.at(-1);
  const base = {
    assetId: profile.assetId,
    windowStart: first ? new Date(first.t).toISOString() : "",
    windowEnd: last ? new Date(last.t).toISOString() : "",
    endpoints,
    nominalCapacityAh: nominal,
    uncertaintySources: {
      currentGainPct: profile.currentSensor.gainErrorPct,
      currentOffsetA: profile.currentSensor.offsetA,
      sensorProvenance: profile.currentSensor.provenance
    }
  };
  if (!first || !last || samples.length < 10) {
    return {
      ...base,
      status: "insufficient_evidence",
      method: "none",
      deliveredAh: { p05: 0, p50: 0, p95: 0 },
      conditions: { durationH: 0 },
      coverage: { fraction: 0, longestGapS: 0, gapCount: 0 },
      reasons: [...reasons, "too_few_samples"]
    };
  }

  // --- integrate measured current, find gaps and frozen sensors ---
  const periodMs = profile.samplePeriodS * 1000;
  let deliveredMeasured = 0; // Ah, discharge positive
  let chargedMeasured = 0;
  let gapMs = 0;
  let gapCount = 0;
  let longestGapMs = 0;
  let interpolationBoundAh = 0;
  let stuckRun = 1;
  let stuckVMin = first.voltageV ?? 0;
  let stuckVMax = first.voltageV ?? 0;
  let stuckDetected = false;
  const temperatures: number[] = [];
  let dischargeCurrentSum = 0;
  let dischargeVoltageSum = 0;
  let dischargeCount = 0;
  const activity = validity.activityThresholdCRate * nominal;

  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]!;
    if (s.temperatureC !== undefined) temperatures.push(s.temperatureC);
    if (s.currentA < -activity) {
      dischargeCurrentSum += -s.currentA;
      dischargeCount += 1;
      if (s.voltageV !== undefined) dischargeVoltageSum += s.voltageV;
    }
    if (i === 0) continue;
    const p = samples[i - 1]!;
    const dtMs = s.t - p.t;
    if (dtMs <= 0) continue;
    const dtH = dtMs / 3_600_000;
    const meanI = (p.currentA + s.currentA) / 2;
    if (meanI < 0) deliveredMeasured += -meanI * dtH;
    else chargedMeasured += meanI * dtH;
    if (dtMs > 2.5 * periodMs) {
      gapCount += 1;
      gapMs += dtMs - periodMs;
      longestGapMs = Math.max(longestGapMs, dtMs);
      interpolationBoundAh += (Math.max(Math.abs(p.currentA), Math.abs(s.currentA)) * 0.25 * dtMs) / 3_600_000;
    }
    // Frozen current reading: identical values in a row while voltage moves.
    if (s.currentA === p.currentA && Math.abs(s.currentA) > activity) {
      stuckRun += 1;
      if (s.voltageV !== undefined) {
        stuckVMin = Math.min(stuckVMin, s.voltageV);
        stuckVMax = Math.max(stuckVMax, s.voltageV);
      }
      if (stuckRun >= validity.stuckRunSamples && stuckVMax - stuckVMin > 0.05) {
        stuckDetected = true;
      }
    } else {
      stuckRun = 1;
      stuckVMin = stuckVMax = s.voltageV ?? 0;
    }
  }

  const durationMs = last.t - first.t;
  const durationH = durationMs / 3_600_000;
  const coverageFraction = durationMs > 0 ? Math.max(0, 1 - gapMs / durationMs) : 0;
  const netDeliveredMeasured = deliveredMeasured - chargedMeasured;
  if (longestGapMs > validity.maxGapS * 1000) blocking.add("data_gap_too_long");
  if (coverageFraction < validity.minCoverage) blocking.add("low_data_coverage");
  if (stuckDetected) blocking.add("current_sensor_stuck");
  if (chargedMeasured > 0.02 * nominal) reasons.add("intermediate_charge_in_window");

  const meanT = temperatures.length ? temperatures.reduce((a, b) => a + b, 0) / temperatures.length : undefined;
  const minT = temperatures.length ? Math.min(...temperatures) : undefined;
  const maxT = temperatures.length ? Math.max(...temperatures) : undefined;
  if (meanT === undefined) reasons.add("temperature_unknown");
  else if (meanT < 15) reasons.add("temperature_below_15c");
  else if (meanT > 35) reasons.add("temperature_above_35c");
  const meanDischargeVoltage = dischargeCount ? dischargeVoltageSum / dischargeCount : profile.seriesCells * 3.2;

  // --- Monte Carlo over declared uncertainty ---
  const draws = options.draws ?? 4000;
  const rng = estimatorRng(`${profile.assetId}|${base.windowStart}|${base.windowEnd}`);
  const g = profile.currentSensor.gainErrorPct / 100;
  const o = profile.currentSensor.offsetA;
  const offsetShare = (o * durationH) / Math.max(1e-9, netDeliveredMeasured);
  if (offsetShare > 0.03) reasons.add("sensor_offset_significant_over_window");
  const delivered: number[] = [];
  const capacity: number[] = [];
  const bothAnchored = endpoints.start === "full_charge_tail" && endpoints.end === "low_voltage_cutoff";
  for (let k = 0; k < draws; k += 1) {
    const gain = (rng() * 2 - 1) * g;
    const offset = (rng() * 2 - 1) * o;
    const interpolation = (rng() * 2 - 1) * interpolationBoundAh;
    // measured = (1+gain)*true + offset  =>  true delivered = (measured + offset*T)/(1+gain)
    const trueDelivered = (netDeliveredMeasured + offset * durationH) / (1 + gain) + interpolation;
    delivered.push(trueDelivered);
    if (bothAnchored) {
      capacity.push(trueDelivered / drawSocSpan(anchors, rng));
    }
  }
  const deliveredInterval = percentiles(delivered);
  const conditions = {
    meanTemperatureC: meanT === undefined ? undefined : round(meanT, 1),
    minTemperatureC: minT === undefined ? undefined : round(minT, 1),
    maxTemperatureC: maxT === undefined ? undefined : round(maxT, 1),
    meanDischargeCRate: dischargeCount ? round(dischargeCurrentSum / dischargeCount / nominal, 3) : undefined,
    meanDischargeVoltageV: round(meanDischargeVoltage, 2),
    durationH: round(durationH, 2)
  };
  const coverage = { fraction: round(coverageFraction, 4), longestGapS: Math.round(longestGapMs / 1000), gapCount };
  const common = {
    ...base,
    deliveredAh: roundInterval(deliveredInterval),
    conditions,
    coverage
  };

  if (blocking.size > 0) {
    return {
      ...common,
      status: "insufficient_evidence",
      method: "none",
      reasons: [...blocking, ...reasons]
    };
  }
  if (bothAnchored) {
    const c = percentiles(capacity);
    return {
      ...common,
      status: "estimate",
      method: "coulomb_count_between_anchors",
      capacityAh: roundInterval(c, 2),
      usableEnergyKwh: roundInterval(
        { p05: (c.p05 * meanDischargeVoltage) / 1000, p50: (c.p50 * meanDischargeVoltage) / 1000, p95: (c.p95 * meanDischargeVoltage) / 1000 },
        3
      ),
      relativeToNameplatePct: roundInterval(
        { p05: (100 * c.p05) / nominal, p50: (100 * c.p50) / nominal, p95: (100 * c.p95) / nominal },
        1
      ),
      reasons: [...reasons]
    };
  }
  if (deliveredInterval.p05 >= validity.minBoundDepthOfNominal * nominal) {
    reasons.add(endpoints.end === "unanchored" ? "discharge_ended_before_empty" : "no_full_charge_before_discharge");
    return {
      ...common,
      status: "lower_bound",
      method: "delivered_charge_lower_bound",
      capacityAtLeastAh: round(deliveredInterval.p05, 2),
      reasons: [...reasons]
    };
  }
  return {
    ...common,
    status: "insufficient_evidence",
    method: "none",
    reasons: ["discharge_too_shallow", ...reasons]
  };
}
