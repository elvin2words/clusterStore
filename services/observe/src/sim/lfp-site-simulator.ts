/**
 * SIMULATED LFP battery + site, used only to test the Observe estimators.
 *
 * Independence rule: this module must not import anything from
 * ../intelligence, and the estimators must not import from here (a test
 * enforces this). The simulator has its own battery physics (OCV table,
 * R0 + RC equivalent circuit, temperature-dependent capacity and
 * resistance), its own sensor error model and its own BMS, and it records
 * ground truth that the estimator never sees.
 *
 * The OCV table is a generic, illustrative LFP shape (flat plateau, steep
 * ends). It is not taken from any vendor datasheet and must not be used as
 * one.
 */
import type { SignalReading, SourceSnapshot } from "../types.ts";

// --------------------------------------------------------------- PRNG ----

export function simRng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  const u = Math.max(rng(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

const uniform = (rng: () => number, low: number, high: number): number => low + (high - low) * rng();
const clip = (value: number, limit: number): number => Math.max(-limit, Math.min(limit, value));

// ------------------------------------------------------ battery model ----

const OCV_SOC = [0, 0.01, 0.02, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.97, 0.98, 0.99, 0.995, 1.0];
const OCV_V = [2.5, 2.8, 2.95, 3.12, 3.2, 3.23, 3.25, 3.275, 3.29, 3.3, 3.31, 3.32, 3.33, 3.34, 3.355, 3.37, 3.4, 3.46, 3.5, 3.6];

function cellOcv(soc: number): number {
  const s = Math.max(0, Math.min(1, soc));
  for (let i = 1; i < OCV_SOC.length; i += 1) {
    if (s <= OCV_SOC[i]!) {
      const f = (s - OCV_SOC[i - 1]!) / (OCV_SOC[i]! - OCV_SOC[i - 1]!);
      return OCV_V[i - 1]! + f * (OCV_V[i]! - OCV_V[i - 1]!);
    }
  }
  return OCV_V.at(-1)!;
}

export interface SimBatteryParams {
  seriesCells: number;
  nominalAh: number;
  stateOfHealth: number;
  temperatureC: number;
}

/** Usable capacity at temperature: the simulator's ground truth for estimates. */
export function simTrueCapacityAh(params: SimBatteryParams): number {
  const coldFactor = 1 - 0.006 * Math.max(0, 25 - params.temperatureC);
  return params.nominalAh * params.stateOfHealth * coldFactor;
}

// -------------------------------------------------------- site model ----

export type SimPhase =
  | { kind: "grid"; maxDurationS: number; charge: "to_full" | "none"; chargeLimitS?: number; restAfterS?: number }
  | {
      kind: "outage";
      /** Outage ends at this duration, at exhaustion + tailS, or when deliveredAh reaches stopAtDeliveredAh. */
      maxDurationS: number;
      tailAfterExhaustionS?: number;
      stopAtDeliveredAh?: number;
    };

export interface SimSensorFaults {
  /** [startS, endS) windows (sim time) with no samples at all. */
  dropouts?: Array<[number, number]>;
  /** [startS, endS) window during which the current reading is frozen. */
  stuckCurrent?: [number, number];
}

export interface SimSiteParams {
  seed: number;
  battery: SimBatteryParams;
  startAt: string;
  samplePeriodS: number;
  initialSoc: number;
  chargeCRate: number;
  cvCellVoltage: number;
  tailCRate: number;
  cutoffCellVoltage: number;
  loadBaseW: number;
  pvPeakW: number;
  inverterEfficiency: number;
  phases: SimPhase[];
  faults?: SimSensorFaults;
}

export interface SimOutageTruth {
  startedAt: string;
  endedAt: string;
  exhaustedAt?: string;
  socAtStart: number;
  socAtEnd: number;
  deliveredAh: number;
}

export interface SimSiteResult {
  snapshots: SourceSnapshot[];
  truth: {
    trueCapacityAh: number;
    stateOfHealth: number;
    sensor: { currentGain: number; currentOffsetA: number; voltageGain: number };
    outages: SimOutageTruth[];
    fullChargeSoc: number[];
  };
}

export function simulateSite(params: SimSiteParams): SimSiteResult {
  const rng = simRng(params.seed * 7919 + 17);
  const { battery } = params;
  const n = battery.seriesCells;
  const trueAh = simTrueCapacityAh(battery);
  const ageFactor = 1 + (1 - battery.stateOfHealth) * 1.5;
  const coldFactor = 1 + 0.03 * Math.max(0, 25 - battery.temperatureC);
  const r0 = n * 0.0005 * (100 / battery.nominalAh) * ageFactor * coldFactor;
  const r1 = r0 * 0.6;
  const tau = 120;

  // Sensor error model (bounded, as a datasheet accuracy spec would be).
  const currentGain = clip(gaussian(rng) * 0.005, 0.012);
  const currentOffsetA = clip(gaussian(rng) * 0.1, 0.3);
  const voltageGain = clip(gaussian(rng) * 0.001, 0.002);
  const bmsGain = gaussian(rng) * 0.03;

  const dt = params.samplePeriodS;
  const startMs = Date.parse(params.startAt);
  let t = 0;
  let soc = params.initialSoc;
  let vrc = 0;
  let bmsSoc = params.initialSoc * 100;
  let lastMeasuredCurrent = 0;
  let loadNoise = 0;
  const phase0 = uniform(rng, 0, 2 * Math.PI);
  const snapshots: SourceSnapshot[] = [];
  const outages: SimOutageTruth[] = [];
  const fullChargeSoc: number[] = [];

  const loadAt = (seconds: number): number => {
    loadNoise = 0.95 * loadNoise + 0.05 * gaussian(rng) * 0.3;
    const daily = 1 + 0.2 * Math.sin((2 * Math.PI * seconds) / 86_400 + phase0);
    return Math.max(0, params.loadBaseW * (daily + loadNoise));
  };
  const pvAt = (seconds: number): number => {
    if (params.pvPeakW <= 0) {
      return 0;
    }
    const hour = (((startMs / 1000 + seconds) % 86_400) + 86_400) % 86_400 / 3600;
    return hour < 6 || hour > 18 ? 0 : params.pvPeakW * Math.sin((Math.PI * (hour - 6)) / 12) ** 2;
  };

  const terminal = (current: number): { v: number; vrcNext: number } => {
    const decay = Math.exp(-dt / tau);
    const vrcNext = vrc * decay + r1 * current * (1 - decay);
    return { v: n * cellOcv(soc) + current * r0 + vrcNext, vrcNext };
  };

  const step = (current: number, grid: boolean, loadW: number, pvW: number, generator = false): void => {
    const { v, vrcNext } = terminal(current);
    vrc = vrcNext;
    const efficiency = current > 0 ? 0.997 : 1;
    soc = Math.max(0, Math.min(1, soc + (efficiency * current * dt) / 3600 / trueAh));
    bmsSoc = Math.max(0, Math.min(100, bmsSoc + ((1 + bmsGain) * current * dt * 100) / 3600 / battery.nominalAh));
    t += dt;

    const inDropout = params.faults?.dropouts?.some(([a, b]) => t >= a && t < b) ?? false;
    if (inDropout) {
      return;
    }
    const stuck = params.faults?.stuckCurrent;
    let measuredCurrent =
      (1 + currentGain) * current + currentOffsetA + gaussian(rng) * (0.05 + 0.003 * Math.abs(current));
    if (stuck && t >= stuck[0] && t < stuck[1]) {
      measuredCurrent = lastMeasuredCurrent;
    } else {
      lastMeasuredCurrent = measuredCurrent;
    }
    const measuredV = (1 + voltageGain) * v + gaussian(rng) * 0.01;
    const readings: SignalReading[] = [
      { signal: "grid_available", value: grid, unit: "bool", source: "device_reported", quality: "good" },
      { signal: "battery_voltage_v", value: round(measuredV, 3), unit: "V", source: "measured", quality: "good" },
      { signal: "battery_current_a", value: round(measuredCurrent, 3), unit: "A", source: "measured", quality: "good" },
      { signal: "battery_temperature_c", value: round(battery.temperatureC + gaussian(rng) * 0.3, 2), unit: "degC", source: "measured", quality: "good" },
      { signal: "battery_soc_pct", value: Math.round(bmsSoc), unit: "pct", source: "device_reported", quality: "good" },
      { signal: "load_power_w", value: round(loadW, 1), unit: "W", source: "measured", quality: "good" },
      { signal: "critical_load_power_w", value: round(loadW, 1), unit: "W", source: "measured", quality: "good" },
      { signal: "pv_power_w", value: round(pvW, 1), unit: "W", source: "measured", quality: "good" },
      { signal: "grid_power_w", value: grid ? round(Math.max(0, loadW - pvW + Math.max(0, current) * v), 1) : 0, unit: "W", source: "measured", quality: "good" },
      { signal: "generator_running", value: generator, unit: "bool", source: "device_reported", quality: "good" }
    ];
    snapshots.push({
      sourceId: "sim-site",
      simulated: true,
      sampledAt: new Date(startMs + t * 1000).toISOString(),
      readings
    });
  };

  for (const phase of params.phases) {
    if (phase.kind === "grid") {
      const end = t + phase.maxDurationS;
      let charging = phase.charge === "to_full";
      const chargeEnd = phase.chargeLimitS === undefined ? end : t + phase.chargeLimitS;
      let inCv = false;
      while (t < end) {
        const load = loadAt(t);
        const pv = pvAt(t);
        let current = 0;
        if (charging && t < chargeEnd) {
          const iCc = params.chargeCRate * battery.nominalAh;
          const decay = Math.exp(-dt / tau);
          const vCv = n * params.cvCellVoltage;
          const iCv = (vCv - n * cellOcv(soc) - vrc * decay) / (r0 + r1 * (1 - decay));
          if (inCv || terminal(iCc).v >= vCv) {
            inCv = true;
            current = Math.max(0, Math.min(iCc, iCv));
          } else {
            current = iCc;
          }
          if (inCv && current < params.tailCRate * battery.nominalAh) {
            charging = false;
            current = 0;
            fullChargeSoc.push(soc);
            bmsSoc = 100;
          }
        } else if (charging) {
          charging = false; // charge time limit reached: not full
        }
        step(current, true, load, pv);
        if (!charging && phase.restAfterS !== undefined && phase.charge === "to_full" && fullChargeSoc.length > 0) {
          // Rest for the requested time after reaching full, then move on.
          const restEnd = Math.min(end, t + phase.restAfterS);
          while (t < restEnd) {
            step(0, true, loadAt(t), pvAt(t));
          }
          break;
        }
      }
    } else {
      const startedAt = new Date(startMs + t * 1000).toISOString();
      const socAtStart = soc;
      const end = t + phase.maxDurationS;
      let exhaustedAtS: number | undefined;
      let delivered = 0;
      while (t < end) {
        if (exhaustedAtS !== undefined && t >= exhaustedAtS + (phase.tailAfterExhaustionS ?? 1_800)) {
          break;
        }
        if (phase.stopAtDeliveredAh !== undefined && delivered >= phase.stopAtDeliveredAh) {
          break;
        }
        const load = loadAt(t);
        const pv = pvAt(t);
        let current = 0;
        if (exhaustedAtS === undefined) {
          const netDcW = (load - pv * params.inverterEfficiency) / params.inverterEfficiency;
          const vNow = terminal(0).v;
          current = -netDcW / Math.max(1, vNow);
          if (current > 0) {
            current = Math.min(current, params.chargeCRate * battery.nominalAh);
          }
          if (terminal(current).v <= n * params.cutoffCellVoltage) {
            exhaustedAtS = t; // inverter low-voltage cutoff: the load is lost
            current = 0;
          }
        }
        if (current < 0) {
          delivered += (-current * dt) / 3600;
        } else {
          delivered -= (current * dt) / 3600;
        }
        step(current, false, exhaustedAtS === undefined ? load : 0, pv);
      }
      outages.push({
        startedAt,
        endedAt: new Date(startMs + t * 1000).toISOString(),
        exhaustedAt: exhaustedAtS === undefined ? undefined : new Date(startMs + exhaustedAtS * 1000).toISOString(),
        socAtStart,
        socAtEnd: soc,
        deliveredAh: delivered
      });
    }
  }

  return {
    snapshots,
    truth: {
      trueCapacityAh: trueAh,
      stateOfHealth: battery.stateOfHealth,
      sensor: { currentGain, currentOffsetA, voltageGain },
      outages,
      fullChargeSoc
    }
  };
}

function round(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

// ----------------------------------------------------- test scenarios ----

export const CAPACITY_SCENARIOS = [
  "full_to_empty",
  "full_to_empty_cold",
  "full_to_empty_gaps",
  "full_to_empty_pv",
  "full_to_empty_long_rest",
  "deep_partial",
  "partial_to_partial",
  "heavy_missing_data",
  "stuck_current_sensor"
] as const;

export type CapacityScenario = (typeof CAPACITY_SCENARIOS)[number];

/** What a correct estimator must return for the scenario. */
export const SCENARIO_EXPECTATION: Record<CapacityScenario, "estimate" | "lower_bound" | "refuse"> = {
  full_to_empty: "estimate",
  full_to_empty_cold: "estimate",
  full_to_empty_gaps: "estimate",
  full_to_empty_pv: "estimate",
  full_to_empty_long_rest: "estimate",
  deep_partial: "lower_bound",
  partial_to_partial: "refuse",
  heavy_missing_data: "refuse",
  stuck_current_sensor: "refuse"
};

export interface CapacityScenarioRun extends SimSiteResult {
  scenario: CapacityScenario;
  seed: number;
  nominalAh: number;
  seriesCells: number;
}

/** One seeded run: charge (or not), rest, then one outage, with scenario-specific faults. */
export function simulateCapacityScenario(scenario: CapacityScenario, seed: number): CapacityScenarioRun {
  const rng = simRng(seed * 104_729 + CAPACITY_SCENARIOS.indexOf(scenario) * 31);
  const nominalAh = [100, 150, 200][Math.floor(rng() * 3)]!;
  const battery: SimBatteryParams = {
    seriesCells: 16,
    nominalAh,
    stateOfHealth: uniform(rng, 0.7, 1.0),
    temperatureC: scenario === "full_to_empty_cold" ? uniform(rng, 3, 10) : uniform(rng, 18, 33)
  };
  const trueAh = simTrueCapacityAh(battery);
  const cRate = uniform(rng, 0.08, 0.25);
  const samplePeriodS = 15;
  const chargeCRate = uniform(rng, 0.2, 0.4);
  const startHour = scenario === "full_to_empty_pv" ? uniform(rng, 2, 5) : uniform(rng, 0, 24);
  const startAt = new Date(Date.UTC(2026, 2, 1) + Math.round(startHour * 3_600_000)).toISOString();
  const restS = scenario === "full_to_empty_long_rest" ? uniform(rng, 6, 14) * 3600 : uniform(rng, 0.5, 3) * 3600;

  const phases: SimPhase[] = [];
  let initialSoc = uniform(rng, 0.2, 0.6);
  let outage: SimPhase = { kind: "outage", maxDurationS: 72 * 3600, tailAfterExhaustionS: 1_800 };
  if (scenario === "partial_to_partial") {
    initialSoc = uniform(rng, 0.25, 0.4);
    // Charge for a limited time so the pack never reaches the CV/tail condition.
    const chargeS = ((uniform(rng, 0.6, 0.85) - initialSoc) * trueAh) / (chargeCRate * nominalAh) * 3600;
    phases.push({ kind: "grid", maxDurationS: chargeS + restS, charge: "to_full", chargeLimitS: chargeS });
    outage = { kind: "outage", maxDurationS: 72 * 3600, stopAtDeliveredAh: uniform(rng, 0.15, 0.4) * nominalAh };
  } else {
    phases.push({ kind: "grid", maxDurationS: 24 * 3600, charge: "to_full", restAfterS: restS });
    if (scenario === "deep_partial") {
      const maxFraction = Math.min(0.65, trueAh / nominalAh - 0.1);
      outage = { kind: "outage", maxDurationS: 72 * 3600, stopAtDeliveredAh: uniform(rng, 0.55, maxFraction) * nominalAh };
    }
  }
  phases.push(outage);
  phases.push({ kind: "grid", maxDurationS: 600, charge: "none" });

  const params: SimSiteParams = {
    seed,
    battery,
    startAt,
    samplePeriodS,
    initialSoc,
    chargeCRate,
    cvCellVoltage: uniform(rng, 3.5, 3.6),
    tailCRate: uniform(rng, 0.03, 0.06),
    cutoffCellVoltage: uniform(rng, 2.8, 2.95),
    loadBaseW: cRate * nominalAh * 51.2,
    pvPeakW: scenario === "full_to_empty_pv" ? uniform(rng, 0.4, 1.0) * cRate * nominalAh * 51.2 : 0,
    inverterEfficiency: uniform(rng, 0.92, 0.96),
    phases
  };

  // Faults are placed inside the discharge window, which is found from a fault-free dry run.
  const dry = simulateSite(params);
  const outageTruth = dry.truth.outages[0]!;
  const startMs = Date.parse(startAt);
  const outageStartS = (Date.parse(outageTruth.startedAt) - startMs) / 1000;
  const outageEndS = (Date.parse(outageTruth.exhaustedAt ?? outageTruth.endedAt) - startMs) / 1000;
  const span = outageEndS - outageStartS;
  const faults: SimSensorFaults = {};
  if (scenario === "full_to_empty_gaps") {
    const count = 3 + Math.floor(rng() * 6);
    faults.dropouts = Array.from({ length: count }, () => {
      const at = outageStartS - 3600 + rng() * (span + 3600);
      return [at, at + uniform(rng, 30, 240)] as [number, number];
    });
  } else if (scenario === "heavy_missing_data") {
    const at = outageStartS + uniform(rng, 0.2, 0.6) * span;
    faults.dropouts = [[at, at + uniform(rng, 20, 60) * 60]];
  } else if (scenario === "stuck_current_sensor") {
    const at = outageStartS + uniform(rng, 0.2, 0.5) * span;
    faults.stuckCurrent = [at, at + uniform(rng, 45, 90) * 60];
  }
  const result = Object.keys(faults).length > 0 ? simulateSite({ ...params, faults }) : dry;
  return { ...result, scenario, seed, nominalAh, seriesCells: 16 };
}

/**
 * The `npm run demo:observe` site: a SIMULATED 51.2 V 200 Ah LFP system at
 * 88% health backing a ~1.2 kW critical load through three outages:
 * one that runs the battery out, one short one (grid returns), and a second
 * that runs it out after the first has measured capacity.
 */
export function simulateDemoSite(seed = 2026): SimSiteResult {
  return simulateSite({
    seed,
    battery: { seriesCells: 16, nominalAh: 200, stateOfHealth: 0.88, temperatureC: 24 },
    startAt: "2026-03-02T06:00:00.000Z",
    samplePeriodS: 30,
    initialSoc: 0.55,
    chargeCRate: 0.3,
    cvCellVoltage: 3.55,
    tailCRate: 0.05,
    cutoffCellVoltage: 2.9,
    loadBaseW: 1_200,
    pvPeakW: 0,
    inverterEfficiency: 0.94,
    phases: [
      { kind: "grid", maxDurationS: 24 * 3600, charge: "to_full", restAfterS: 3 * 3600 },
      { kind: "outage", maxDurationS: 48 * 3600, tailAfterExhaustionS: 1_800 },
      { kind: "grid", maxDurationS: 24 * 3600, charge: "to_full", restAfterS: 5 * 3600 },
      { kind: "outage", maxDurationS: 2.5 * 3600 },
      { kind: "grid", maxDurationS: 24 * 3600, charge: "to_full", restAfterS: 4 * 3600 },
      { kind: "outage", maxDurationS: 48 * 3600, tailAfterExhaustionS: 1_800 },
      { kind: "grid", maxDurationS: 2 * 3600, charge: "none" }
    ]
  });
}
