/**
 * Outage intelligence (Milestone 3): PROVE, PREDICT, ADVISE.
 *
 * Consumes the evidence log record by record (sample time, not log time) and:
 * - detects outages from grid_available and segments charge/discharge;
 * - recognises physical reference points: a FULL anchor (CV charge tail) and
 *   an EMPTY anchor (loaded low-voltage cutoff);
 * - assesses usable capacity for each outage (see capacity.ts);
 * - forecasts critical-load autonomy with an interval and scores each
 *   forecast against what actually happened;
 * - records shadow recommendations (what it WOULD advise) and their outcomes.
 *   Observe never acts on them: there is no command path.
 *
 * Every output carries reason codes. BMS-reported SoC is never used.
 * Results are queued as log events (drainEvents) so they become part of the
 * signed evidence chain (Milestone 4).
 */
import type { LogRecord } from "../types.ts";
import {
  anchorRules,
  assessCapacityWindow,
  drawSocSpan,
  estimatorRng,
  percentiles,
  validityRules,
  type BatteryEvidenceProfile,
  type CapacityAssessment,
  type Interval,
  type WindowSample
} from "./capacity.ts";

export interface AnalyzerSample extends WindowSample {
  seq: number;
  grid?: boolean;
  criticalLoadW?: number;
}

export interface AutonomyForecast {
  status: "estimate" | "insufficient_evidence";
  at: string;
  /** Hours until the battery can no longer carry the critical load. */
  p05Hours?: number;
  p50Hours?: number;
  p95Hours?: number;
  basis: string;
  capacityBasis?: "measured" | "nameplate_prior";
  reasons: string[];
}

export interface ForecastScore {
  forecastAt: string;
  outageStartedAt: string;
  interval: Interval;
  /** Observed hours from forecast to exhaustion, or a lower limit if censored. */
  actualHours: number;
  censored: boolean;
  verdict: "covered" | "missed_low" | "missed_high" | "consistent_censored" | "contradicted_censored";
}

export interface ShadowRecommendation {
  id: string;
  at: string;
  code: "shed_noncritical_load" | "full_charge_for_capacity_test" | "inspect_low_capacity";
  wouldAdvise: string;
  rationale: string;
  evidence: Record<string, unknown>;
  outcome?: { at: string; result: string; detail?: Record<string, unknown> };
}

export interface OutageSummary {
  startedAt: string;
  endedAt?: string;
  durationH?: number;
  exhaustedAt?: string;
  assessment?: CapacityAssessment;
  forecastsScored: ForecastScore[];
}

export interface Segment {
  kind: "charge" | "discharge" | "rest";
  startedAt: string;
  endedAt: string;
  ah: number;
}

export interface QueuedEvent {
  event: string;
  at: string;
  detail: Record<string, unknown>;
}

interface LiveOutage {
  startT: number;
  startSeq: number;
  lowVoltageT?: number;
  exhaustedT?: number;
  lastDischargeT?: number;
  nextForecastT: number;
  forecasts: AutonomyForecast[];
  shedRecommended?: ShadowRecommendation;
}

const HOUR_MS = 3_600_000;
/** A loaded low-voltage reading confirms a cutoff only if the load drops within this window. */
const CUTOFF_CONFIRM_WINDOW_MS = 10 * 60_000;
const iso = (t: number): string => new Date(t).toISOString();
const round = (value: number, digits = 2): number => Math.round(value * 10 ** digits) / 10 ** digits;

export interface OutageAnalyzerOptions {
  profile: BatteryEvidenceProfile;
  /** Minutes between scored forecasts during an outage (default 60). */
  forecastEveryMin?: number;
  /** p50 hours below which load shedding is (shadow-)advised (default 2). */
  shedBelowHours?: number;
  draws?: number;
}

export class OutageAnalyzer {
  private readonly profile: BatteryEvidenceProfile;
  private readonly anchors;
  private readonly validity;
  private readonly options: OutageAnalyzerOptions;
  private readonly buffer: AnalyzerSample[] = [];
  private readonly events: QueuedEvent[] = [];
  private fullAnchor?: { t: number; seq: number };
  private lastChargingAboveTailT?: number;
  private grid?: boolean;
  private outage?: LiveOutage;
  private readonly outages: OutageSummary[] = [];
  private readonly assessments: CapacityAssessment[] = [];
  private readonly scores: ForecastScore[] = [];
  private readonly recommendations: ShadowRecommendation[] = [];
  private segment?: Segment & { startT: number; lastT: number };
  private readonly segments: Segment[] = [];
  private lastT?: number;
  private simulated = false;
  private counter = 0;

  public constructor(options: OutageAnalyzerOptions) {
    this.options = options;
    this.profile = options.profile;
    this.anchors = anchorRules(options.profile);
    this.validity = validityRules(options.profile);
  }

  // ------------------------------------------------------------ input ----

  public ingest(record: LogRecord): void {
    if (record.kind !== "sample") {
      return;
    }
    this.simulated ||= record.simulated;
    const t = Date.parse(record.sampledAt);
    if (!Number.isFinite(t) || (this.lastT !== undefined && t <= this.lastT)) {
      return;
    }
    const value = (name: string): number | boolean | undefined => {
      const reading = record.readings.find((r) => r.signal === name);
      if (!reading || reading.quality === "bad" || reading.value === null) {
        return undefined;
      }
      return reading.value;
    };
    const num = (name: string): number | undefined => {
      const v = value(name);
      return typeof v === "number" && Number.isFinite(v) ? v : undefined;
    };
    const gridValue = value("grid_available");
    const sample: AnalyzerSample = {
      seq: record.seq,
      t,
      currentA: num("battery_current_a") ?? Number.NaN,
      voltageV: num("battery_voltage_v"),
      temperatureC: num("battery_temperature_c"),
      grid: typeof gridValue === "boolean" ? gridValue : undefined,
      criticalLoadW: num("critical_load_power_w") ?? num("load_power_w")
    };
    this.lastT = t;
    this.onSample(sample);
  }

  /** Close any open outage at the end of a replay so it is still assessed. */
  public finalize(): void {
    if (this.outage && this.lastT !== undefined) {
      this.endOutage(this.lastT, "data_ended");
    }
  }

  public drainEvents(): QueuedEvent[] {
    return this.events.splice(0, this.events.length);
  }

  // ----------------------------------------------------------- output ----

  public summary(): Record<string, unknown> {
    const now = this.lastT;
    const latestEstimate = [...this.assessments].reverse().find((a) => a.status === "estimate");
    const scoredUncensored = this.scores.filter((s) => !s.censored);
    return {
      simulated: this.simulated,
      currentOutage: this.outage
        ? { startedAt: iso(this.outage.startT), exhausted: this.outage.exhaustedT !== undefined }
        : undefined,
      autonomy: now === undefined ? { status: "insufficient_evidence", reasons: ["no_samples"] } : this.forecast(now),
      capacity: latestEstimate ?? this.assessments.at(-1) ?? { status: "insufficient_evidence", reasons: ["no_outage_assessed_yet"] },
      capacityHistory: this.assessments.map((a) => ({
        windowEnd: a.windowEnd,
        status: a.status,
        capacityAh: a.capacityAh,
        capacityAtLeastAh: a.capacityAtLeastAh,
        relativeToNameplatePct: a.relativeToNameplatePct,
        meanTemperatureC: a.conditions.meanTemperatureC,
        reasons: a.reasons
      })),
      fullChargeReference: this.fullAnchor ? iso(this.fullAnchor.t) : undefined,
      outages: this.outages.slice(-20),
      forecastScoring: {
        scored: this.scores.length,
        uncensored: scoredUncensored.length,
        covered: scoredUncensored.filter((s) => s.verdict === "covered").length,
        contradicted: this.scores.filter((s) => s.verdict === "contradicted_censored").length,
        recent: this.scores.slice(-10)
      },
      recommendations: this.recommendations.slice(-20),
      segments: this.segments.slice(-20)
    };
  }

  public capacityAssessments(): CapacityAssessment[] {
    return [...this.assessments];
  }

  public forecastScores(): ForecastScore[] {
    return [...this.scores];
  }

  public shadowRecommendations(): ShadowRecommendation[] {
    return [...this.recommendations];
  }

  public outageHistory(): OutageSummary[] {
    return [...this.outages];
  }

  // --------------------------------------------------------- internals ----

  private onSample(sample: AnalyzerSample): void {
    const nominal = this.profile.nominalCapacityAh;
    const cells = this.profile.seriesCells;
    const activity = this.validity.activityThresholdCRate * nominal;
    const hasCurrent = Number.isFinite(sample.currentA);
    if (hasCurrent) {
      this.buffer.push(sample);
      const horizon = sample.t - this.validity.maxAnchorAgeS * 1000 - 2 * HOUR_MS;
      // An expired full-charge reference pins nothing, unless the open outage
      // started while it was still valid and its assessment will need it.
      const anchorPin =
        this.fullAnchor !== undefined && this.outage !== undefined && this.anchorUsableFor(this.outage.startT)
          ? this.fullAnchor.t
          : horizon;
      const keepFrom = Math.min(horizon, anchorPin, this.outage?.startT ?? horizon);
      let drop = 0;
      while (drop < this.buffer.length && this.buffer[drop]!.t < keepFrom) drop += 1;
      if (drop > 0) this.buffer.splice(0, drop);
      this.updateSegment(sample, activity);
    }

    // Full anchor: high voltage while the charge current tapers below the tail.
    if (hasCurrent && sample.voltageV !== undefined) {
      const tail = this.anchors.fullTailCRate * nominal;
      if (sample.currentA > tail) {
        this.lastChargingAboveTailT = sample.t;
      } else if (
        sample.voltageV >= cells * this.anchors.fullCellVoltage &&
        Math.abs(sample.currentA) <= tail &&
        this.lastChargingAboveTailT !== undefined &&
        sample.t - this.lastChargingAboveTailT <= 10 * 60_000
      ) {
        const isNew = !this.fullAnchor || sample.t - this.fullAnchor.t > HOUR_MS;
        this.fullAnchor = { t: sample.t, seq: sample.seq };
        if (isNew) {
          this.queue("full_charge_reference", sample.t, {
            voltageV: sample.voltageV,
            currentA: sample.currentA,
            rule: `V >= ${cells} x ${this.anchors.fullCellVoltage} V and |I| <= ${round(tail)} A after charging`
          });
          this.resolveRecommendations("full_charge_for_capacity_test", sample.t, "full_charge_observed");
        }
      }
    }

    // Outage state machine.
    if (sample.grid === false && this.grid !== false) {
      this.startOutage(sample);
    } else if (sample.grid === true && this.outage) {
      this.endOutage(sample.t, "grid_returned");
    }
    if (sample.grid !== undefined) {
      this.grid = sample.grid;
    }

    if (this.outage && hasCurrent) {
      const outage = this.outage;
      if (sample.currentA < -activity) {
        outage.lastDischargeT = sample.t;
        if (sample.voltageV !== undefined && outage.exhaustedT === undefined) {
          // Only the latest run of loaded low-voltage readings counts: a dip
          // that recovers while discharge continues is not an empty point.
          outage.lowVoltageT =
            sample.voltageV <= cells * this.anchors.emptyCellVoltageUnderLoad ? sample.t : undefined;
        }
      } else if (
        outage.lowVoltageT !== undefined &&
        outage.exhaustedT === undefined &&
        Math.abs(sample.currentA) < activity &&
        sample.t - outage.lowVoltageT <= CUTOFF_CONFIRM_WINDOW_MS
      ) {
        // Load dropped right after a loaded low-voltage reading: inverter cutoff.
        outage.exhaustedT = outage.lowVoltageT;
        this.queue("battery_exhausted", outage.lowVoltageT, { outageStartedAt: iso(outage.startT) });
      }
      if (outage.exhaustedT === undefined && sample.t >= outage.nextForecastT) {
        this.recordForecast(sample.t);
        outage.nextForecastT = sample.t + (this.options.forecastEveryMin ?? 60) * 60_000;
      }
    }

    if (sample.grid === true && !this.outage) {
      this.maybeRecommendFullCharge(sample.t);
    }
  }

  private updateSegment(sample: AnalyzerSample, activity: number): void {
    const kind: Segment["kind"] =
      sample.currentA > activity ? "charge" : sample.currentA < -activity ? "discharge" : "rest";
    const current = this.segment;
    if (current && current.kind === kind && sample.t - current.lastT <= 10 * 60_000) {
      current.ah += (Math.abs(sample.currentA) * (sample.t - current.lastT)) / HOUR_MS;
      current.lastT = sample.t;
      current.endedAt = iso(sample.t);
      return;
    }
    if (current && current.lastT - current.startT >= 5 * 60_000) {
      this.segments.push({ kind: current.kind, startedAt: current.startedAt, endedAt: current.endedAt, ah: round(current.ah) });
      if (this.segments.length > 200) this.segments.shift();
    }
    this.segment = { kind, startedAt: iso(sample.t), endedAt: iso(sample.t), ah: 0, startT: sample.t, lastT: sample.t };
  }

  /** A full-charge reference recorded before `outageStartT` and not too old at that moment. */
  private anchorUsableFor(outageStartT: number): boolean {
    return (
      this.fullAnchor !== undefined &&
      this.fullAnchor.t <= outageStartT &&
      outageStartT - this.fullAnchor.t <= this.validity.maxAnchorAgeS * 1000
    );
  }

  private startOutage(sample: AnalyzerSample): void {
    this.outage = { startT: sample.t, startSeq: sample.seq, nextForecastT: sample.t, forecasts: [] };
    this.queue("outage_started", sample.t, { seq: sample.seq });
  }

  private endOutage(t: number, cause: "grid_returned" | "data_ended"): void {
    const outage = this.outage!;
    this.outage = undefined;
    const fullAnchorUsable = this.anchorUsableFor(outage.startT);
    const startT = fullAnchorUsable ? this.fullAnchor!.t : outage.startT;
    // Only a confirmed cutoff is an empty point; a low-voltage reading alone is not.
    const emptyT = outage.exhaustedT;
    const endT = emptyT ?? outage.lastDischargeT ?? t;
    const samples = this.buffer.filter((s) => s.t >= startT && s.t <= endT);
    const extra: string[] = [];
    if (!fullAnchorUsable) extra.push(this.fullAnchor ? "full_charge_reference_too_old" : "no_full_charge_reference");
    if (emptyT === undefined) extra.push("no_empty_reference");
    if (cause === "data_ended") extra.push("outage_still_open_when_data_ended");
    const assessment = assessCapacityWindow(
      samples,
      {
        start: fullAnchorUsable ? "full_charge_tail" : "unanchored",
        end: emptyT !== undefined ? "low_voltage_cutoff" : "unanchored"
      },
      this.profile,
      { draws: this.options.draws, extraReasons: extra }
    );
    this.assessments.push(assessment);
    if (this.assessments.length > 100) this.assessments.shift();

    const scored: ForecastScore[] = [];
    for (const forecast of outage.forecasts) {
      if (forecast.status !== "estimate") continue;
      const ft = Date.parse(forecast.at);
      const interval = { p05: forecast.p05Hours!, p50: forecast.p50Hours!, p95: forecast.p95Hours! };
      const censored = outage.exhaustedT === undefined;
      const actualHours = round(((outage.exhaustedT ?? t) - ft) / HOUR_MS, 3);
      const verdict: ForecastScore["verdict"] = censored
        ? interval.p95 < actualHours
          ? "contradicted_censored"
          : "consistent_censored"
        : actualHours < interval.p05
          ? "missed_high"
          : actualHours > interval.p95
            ? "missed_low"
            : "covered";
      const score = { forecastAt: forecast.at, outageStartedAt: iso(outage.startT), interval, actualHours, censored, verdict };
      scored.push(score);
      this.scores.push(score);
      this.queue("forecast_scored", t, { ...score });
    }
    if (this.scores.length > 500) this.scores.splice(0, this.scores.length - 500);

    if (outage.shedRecommended) {
      this.resolve(outage.shedRecommended, t, outage.exhaustedT !== undefined ? "battery_exhausted_during_outage" : "grid_returned_before_exhaustion", {
        hoursAfterRecommendation: round(((outage.exhaustedT ?? t) - Date.parse(outage.shedRecommended.at)) / HOUR_MS)
      });
    }

    const summary: OutageSummary = {
      startedAt: iso(outage.startT),
      endedAt: iso(t),
      durationH: round((t - outage.startT) / HOUR_MS),
      exhaustedAt: outage.exhaustedT === undefined ? undefined : iso(outage.exhaustedT),
      assessment,
      forecastsScored: scored
    };
    this.outages.push(summary);
    if (this.outages.length > 100) this.outages.shift();
    this.queue("outage_ended", t, { startedAt: summary.startedAt, durationH: summary.durationH, exhaustedAt: summary.exhaustedAt, cause });
    this.queue("capacity_assessed", t, { ...assessment });

    if (assessment.status === "estimate" && assessment.relativeToNameplatePct!.p95 < 80) {
      this.recommend("inspect_low_capacity", t, {
        wouldAdvise: "Arrange a battery inspection or warranty review.",
        rationale: `Measured usable capacity is below 80% of nameplate even at the optimistic end of the interval (p95 ${assessment.relativeToNameplatePct!.p95}%).`,
        evidence: { capacityAh: assessment.capacityAh, conditions: assessment.conditions }
      });
    }
  }

  private recordForecast(t: number): void {
    const forecast = this.forecast(t);
    this.outage!.forecasts.push(forecast);
    this.queue("autonomy_forecast", t, { ...forecast, outageStartedAt: iso(this.outage!.startT) });
    const shedBelow = this.options.shedBelowHours ?? 2;
    if (forecast.status === "estimate" && forecast.p50Hours! < shedBelow && !this.outage!.shedRecommended) {
      this.outage!.shedRecommended = this.recommend("shed_noncritical_load", t, {
        wouldAdvise: "Switch off non-critical loads now.",
        rationale: `Median forecast autonomy ${forecast.p50Hours} h is below ${shedBelow} h.`,
        evidence: { forecast }
      });
    }
  }

  /** Autonomy forecast at sample time t (exposed through summary()). */
  public forecast(t: number): AutonomyForecast {
    const reasons: string[] = ["bms_soc_not_used"];
    const at = iso(t);
    const nominal = this.profile.nominalCapacityAh;
    if (this.outage?.exhaustedT !== undefined) {
      return { status: "estimate", at, p05Hours: 0, p50Hours: 0, p95Hours: 0, basis: "battery_exhausted_low_voltage_cutoff", reasons };
    }
    if (!this.fullAnchor || t - this.fullAnchor.t > this.validity.maxAnchorAgeS * 1000) {
      return {
        status: "insufficient_evidence",
        at,
        basis: "none",
        reasons: [...reasons, this.fullAnchor ? "full_charge_reference_too_old" : "no_full_charge_reference"]
      };
    }
    const since = this.buffer.filter((s) => s.t >= this.fullAnchor!.t && s.t <= t);
    let netDelivered = 0;
    let maxGapMs = 0;
    for (let i = 1; i < since.length; i += 1) {
      const dt = since[i]!.t - since[i - 1]!.t;
      maxGapMs = Math.max(maxGapMs, dt);
      netDelivered += (-(since[i]!.currentA + since[i - 1]!.currentA) / 2) * (dt / HOUR_MS);
    }
    if (maxGapMs > this.validity.maxGapS * 1000) {
      return { status: "insufficient_evidence", at, basis: "none", reasons: [...reasons, "data_gap_since_full_charge"] };
    }
    const sinceH = (t - this.fullAnchor.t) / HOUR_MS;

    // Capacity: latest measured estimate, else a wide nameplate prior bounded below by proven charge.
    const estimate = [...this.assessments].reverse().find((a) => a.status === "estimate");
    const bestLowerBound = Math.max(0, ...this.assessments.map((a) => a.capacityAtLeastAh ?? 0));
    const capacityBasis: AutonomyForecast["capacityBasis"] = estimate ? "measured" : "nameplate_prior";
    if (!estimate) reasons.push("capacity_not_yet_measured_using_nameplate_prior");

    // Drain: measured discharge current in this outage, else critical load converted to DC.
    const recent = this.buffer.filter((s) => s.t > t - 30 * 60_000 && s.t <= t);
    const inOutageDischarge = this.outage ? recent.filter((s) => s.t >= this.outage!.startT && s.currentA < 0) : [];
    let drainA: number;
    let basis: string;
    let efficiencyUncertain = false;
    if (inOutageDischarge.length >= 10) {
      drainA = -inOutageDischarge.reduce((sum, s) => sum + s.currentA, 0) / inOutageDischarge.length;
      basis = "measured_discharge_current_last_30min";
    } else {
      const loads = recent.filter((s) => s.criticalLoadW !== undefined);
      const volts = recent.filter((s) => s.voltageV !== undefined);
      if (loads.length < 4 || volts.length < 4) {
        return { status: "insufficient_evidence", at, basis: "none", reasons: [...reasons, "no_recent_critical_load_measurement"] };
      }
      const loadW = loads.reduce((sum, s) => sum + s.criticalLoadW!, 0) / loads.length;
      const v = volts.reduce((sum, s) => sum + s.voltageV!, 0) / volts.length;
      drainA = loadW / v; // efficiency applied per draw below
      efficiencyUncertain = true;
      basis = "critical_load_power_last_30min_via_assumed_inverter_efficiency";
      reasons.push("inverter_efficiency_assumed_0.88_to_0.97");
    }
    if (!(drainA > 0.002 * nominal)) {
      return { status: "insufficient_evidence", at, basis, reasons: [...reasons, "no_measurable_drain"] };
    }

    // Load variability over the coming hours: spread of hourly means over the last 24 h.
    const hourly = new Map<number, { sum: number; n: number }>();
    for (const s of this.buffer) {
      if (s.t < t - 24 * HOUR_MS || s.criticalLoadW === undefined || s.criticalLoadW <= 0) continue;
      const key = Math.floor(s.t / HOUR_MS);
      const bucket = hourly.get(key) ?? { sum: 0, n: 0 };
      bucket.sum += s.criticalLoadW;
      bucket.n += 1;
      hourly.set(key, bucket);
    }
    const logs = [...hourly.values()].filter((b) => b.n >= 4).map((b) => Math.log(b.sum / b.n));
    let sigma = 0.25;
    if (logs.length >= 4) {
      const mean = logs.reduce((a, b) => a + b, 0) / logs.length;
      sigma = Math.max(0.1, Math.sqrt(logs.reduce((a, b) => a + (b - mean) ** 2, 0) / (logs.length - 1)));
    } else {
      reasons.push("short_load_history_wide_interval");
    }

    const rng = estimatorRng(`forecast|${at}`);
    const draws = this.options.draws ?? 4000;
    const g = this.profile.currentSensor.gainErrorPct / 100;
    const o = this.profile.currentSensor.offsetA;
    const hours: number[] = [];
    const normal = (): number => {
      const u = Math.max(rng(), 1e-12);
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
    };
    for (let k = 0; k < draws; k += 1) {
      let capacity: number;
      if (estimate) {
        const c = estimate.capacityAh!;
        capacity = c.p50 + normal() * ((c.p95 - c.p05) / 3.29);
      } else {
        capacity = nominal * (0.6 + 0.4 * rng());
      }
      capacity = Math.max(capacity, bestLowerBound);
      const delivered = (netDelivered + (rng() * 2 - 1) * o * sinceH) / (1 + (rng() * 2 - 1) * g);
      const remainingAh = Math.max(0, drawSocSpan(this.anchors, rng) * capacity - delivered);
      const efficiency = efficiencyUncertain ? 0.88 + rng() * 0.09 : 1;
      const futureDrain = (drainA / efficiency) * Math.exp(normal() * sigma);
      hours.push(remainingAh / futureDrain);
    }
    const h = percentiles(hours);
    return {
      status: "estimate",
      at,
      p05Hours: round(h.p05),
      p50Hours: round(h.p50),
      p95Hours: round(h.p95),
      basis,
      capacityBasis,
      reasons
    };
  }

  private maybeRecommendFullCharge(t: number): void {
    const stale = !this.fullAnchor || t - this.fullAnchor.t > this.validity.maxAnchorAgeS * 1000;
    const open = this.recommendations.some((r) => r.code === "full_charge_for_capacity_test" && !r.outcome);
    if (!stale || open || this.buffer.length < 100) return;
    this.recommend("full_charge_for_capacity_test", t, {
      wouldAdvise: "Allow one complete charge (until the charger tapers off) while the grid is available.",
      rationale: "Without a recent full-charge reference, neither capacity nor autonomy can be measured.",
      evidence: { lastFullChargeReference: this.fullAnchor ? iso(this.fullAnchor.t) : null }
    });
  }

  private recommend(
    code: ShadowRecommendation["code"],
    t: number,
    body: Pick<ShadowRecommendation, "wouldAdvise" | "rationale" | "evidence">
  ): ShadowRecommendation {
    this.counter += 1;
    const recommendation: ShadowRecommendation = { id: `rec-${String(this.counter)}`, at: iso(t), code, ...body };
    this.recommendations.push(recommendation);
    if (this.recommendations.length > 200) this.recommendations.shift();
    this.queue("shadow_recommendation", t, { ...recommendation, mode: "shadow_not_actioned" });
    return recommendation;
  }

  private resolveRecommendations(code: ShadowRecommendation["code"], t: number, result: string): void {
    for (const recommendation of this.recommendations) {
      if (recommendation.code === code && !recommendation.outcome) {
        this.resolve(recommendation, t, result, {
          hoursAfterRecommendation: round((t - Date.parse(recommendation.at)) / HOUR_MS)
        });
      }
    }
  }

  private resolve(recommendation: ShadowRecommendation, t: number, result: string, detail?: Record<string, unknown>): void {
    recommendation.outcome = { at: iso(t), result, detail };
    this.queue("shadow_recommendation_outcome", t, { id: recommendation.id, code: recommendation.code, ...recommendation.outcome });
  }

  private queue(event: string, t: number, detail: Record<string, unknown>): void {
    this.events.push({ event, at: iso(t), detail: { ...detail, simulated: this.simulated } });
  }
}
