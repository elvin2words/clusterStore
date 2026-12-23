/**
 * One-page battery health report for a non-engineer.
 *
 * The report is a pure function of the sealed evidence records (no clock, no
 * hidden state), so the offline verifier can rebuild it and detect any edit
 * to its claims. Every claim names the record numbers it rests on.
 */
import type { BatteryEvidenceProfile, CapacityAssessment, Interval } from "../intelligence/capacity.ts";
import type { LogRecord } from "../types.ts";

export const HEALTH_REPORT_SCHEMA = "clusterstore.health-report/1";

export const LIMITATIONS = [
  "A valid signature shows that these records were not altered after this device recorded them. It does not prove that the sensors were accurate, and it does not guarantee the battery's future life.",
  "Capacity is measured from real outages. Each result applies to the temperature and load during that outage.",
  "Results are only as good as the current sensor's stated accuracy.",
  "The battery's own state-of-charge display is not used for any result.",
  "Records made after the latest off-device anchor could still be withheld without detection.",
  "A person with full control of the device and its key could sign false records. A hardware-protected key reduces this risk; it is not yet used."
];

const PLAIN_REASONS: Record<string, string> = {
  no_full_charge_reference: "the battery had not been fully charged before the outage, so there was no known starting point",
  full_charge_reference_too_old: "the last full charge was too long before the outage",
  no_empty_reference: "the outage ended before the battery ran low, so only a minimum can be stated",
  discharge_too_shallow: "too little energy was used to say anything about capacity",
  data_gap_too_long: "measurements were missing for more than 10 minutes during the test",
  low_data_coverage: "too many measurements were missing",
  current_sensor_stuck: "the current sensor appeared frozen, so its readings were not trusted",
  too_few_samples: "there were too few measurements",
  outage_still_open_when_data_ended: "the recording ended during the outage",
  temperature_below_15c: "the battery was cold (below 15 °C); cold batteries temporarily deliver less",
  temperature_above_35c: "the battery was hot (above 35 °C)",
  temperature_unknown: "the battery temperature was not measured",
  intermediate_charge_in_window: "the battery was partly recharged during the test (for example by solar); this was accounted for",
  sensor_offset_significant_over_window: "the current sensor's small zero error mattered over this long test and widened the range"
};

export function plainReason(code: string): string {
  return PLAIN_REASONS[code] ?? code.replaceAll("_", " ");
}

export interface HealthReport {
  schema: typeof HEALTH_REPORT_SCHEMA;
  simulated: boolean;
  siteId: string;
  deviceId: string;
  evidence: { firstSeq: number; lastSeq: number; headHash: string; keyId: string; records: number };
  period: { from: string; to: string };
  battery?: {
    assetId: string;
    chemistry: string;
    nominalCapacityAh: number;
    nominalEnergyKwh: number;
    sensor: string;
    evidenceSeq: number;
  };
  headline: {
    status: "measured" | "at_least" | "not_measured";
    text: string;
    measuredAt?: string;
    energyKwh?: Interval;
    relativeToRatedPct?: Interval;
    evidenceSeq?: number;
  };
  conditions?: { text: string; temperatureC?: number; durationH: number; dataCoveragePct: number };
  trend: Array<{ date: string; result: string; relativeToRatedPct?: number; evidenceSeq: number }>;
  outages: Array<{
    startedAt: string;
    durationH?: number;
    ranOut: boolean;
    forecast?: string;
    forecastVerdict?: string;
    evidenceSeqs: number[];
  }>;
  forecastAccuracy: { scored: number; withinRange: number; outsideRange: number; gridReturnedFirst: number };
  evidenceGaps: string[];
  advice: Array<{ at: string; text: string; outcome?: string; evidenceSeq: number }>;
  limitations: string[];
}

type EventRecord = Extract<LogRecord, { kind: "event" }>;

const kwh = (ah: number, volts: number): number => Math.round((ah * volts) / 10) / 100;
const fmt = (value: number, digits = 1): string => value.toFixed(digits);
const day = (isoTime: string): string => isoTime.slice(0, 16).replace("T", " ") + " UTC";

export function buildHealthReport(
  records: LogRecord[],
  meta: { siteId: string; deviceId: string; keyId: string }
): HealthReport {
  const events = records.filter((r): r is EventRecord => r.kind === "event");
  const byEvent = (name: string): EventRecord[] => events.filter((e) => e.event === name);
  const simulated = records.some((r) => (r.kind === "sample" && r.simulated) || (r.kind === "event" && r.detail?.simulated === true));
  const profileEvent = byEvent("evidence.battery_profile").at(-1);
  const profile = profileEvent?.detail?.profile as BatteryEvidenceProfile | undefined;
  const nominalKwh = profile ? kwh(profile.nominalCapacityAh, profile.seriesCells * 3.2) : undefined;

  const assessments = byEvent("intelligence.capacity_assessed").map((e) => ({
    seq: e.seq,
    a: e.detail as unknown as CapacityAssessment
  }));
  const latestEstimate = [...assessments].reverse().find((x) => x.a.status === "estimate");
  const latestBound = [...assessments].reverse().find((x) => x.a.status === "lower_bound");

  let headline: HealthReport["headline"];
  let conditions: HealthReport["conditions"];
  if (latestEstimate) {
    const a = latestEstimate.a;
    const e = a.usableEnergyKwh!;
    const pct = a.relativeToNameplatePct!;
    headline = {
      status: "measured",
      text:
        `During the outage that ended ${day(a.windowEnd)} the battery delivered about ${fmt(e.p50)} kWh of usable energy, ` +
        `and holds ${fmt(pct.p50, 0)}% of its rated charge capacity (amp-hours). We are 90% confident the true energy is between ${fmt(e.p05)} and ${fmt(e.p95)} kWh, ` +
        `and the capacity between ${fmt(pct.p05, 0)}% and ${fmt(pct.p95, 0)}% of rated.`,
      measuredAt: a.windowEnd,
      energyKwh: e,
      relativeToRatedPct: pct,
      evidenceSeq: latestEstimate.seq
    };
    const c = a.conditions;
    conditions = {
      text:
        `Measured from a full charge to the inverter's low-battery cut-off over ${fmt(c.durationH)} hours` +
        (c.meanTemperatureC !== undefined ? ` at an average ${fmt(c.meanTemperatureC)} °C` : "") +
        (c.meanDischargeCRate !== undefined ? `, with the load drawing about ${fmt(c.meanDischargeCRate * 100, 0)}% of rated capacity per hour` : "") +
        `. ${fmt(a.coverage.fraction * 100, 1)}% of expected measurements were present.`,
      temperatureC: c.meanTemperatureC,
      durationH: c.durationH,
      dataCoveragePct: Math.round(a.coverage.fraction * 1000) / 10
    };
  } else if (latestBound) {
    const a = latestBound.a;
    const atLeastKwh = kwh(a.capacityAtLeastAh!, a.conditions.meanDischargeVoltageV ?? (profile ? profile.seriesCells * 3.2 : 0));
    headline = {
      status: "at_least",
      text: `Not fully measured yet. The battery has proven it can deliver at least ${fmt(atLeastKwh)} kWh; its full capacity can only be measured when an outage runs it down from a full charge.`,
      measuredAt: a.windowEnd,
      evidenceSeq: latestBound.seq
    };
  } else {
    const reasons = assessments.flatMap((x) => x.a.reasons.filter((r) => r in PLAIN_REASONS)).map(plainReason);
    headline = {
      status: "not_measured",
      text:
        assessments.length === 0
          ? "Not measured yet: no outage has been recorded."
          : `Not measured yet: ${[...new Set(reasons)].join("; ") || "no outage gave enough evidence"}.`
    };
  }

  const trend = assessments.map(({ seq, a }) => ({
    date: a.windowEnd || a.windowStart,
    result:
      a.status === "estimate"
        ? `${fmt(a.usableEnergyKwh!.p05)}–${fmt(a.usableEnergyKwh!.p95)} kWh (${fmt(a.relativeToNameplatePct!.p50, 0)}% of rated)`
        : a.status === "lower_bound"
          ? `at least ${fmt(a.capacityAtLeastAh!, 0)} Ah`
          : `no result: ${a.reasons.filter((r) => r in PLAIN_REASONS && !r.startsWith("temperature")).map(plainReason).join("; ") || "insufficient evidence"}`,
    relativeToRatedPct: a.relativeToNameplatePct?.p50,
    evidenceSeq: seq
  }));

  const forecasts = byEvent("intelligence.autonomy_forecast");
  const scores = byEvent("intelligence.forecast_scored");
  const outages = byEvent("intelligence.outage_started").map((start) => {
    const ended = byEvent("intelligence.outage_ended").find((e) => e.detail?.startedAt === start.at);
    const exhausted = byEvent("intelligence.battery_exhausted").find((e) => e.detail?.outageStartedAt === start.at);
    const first = forecasts.find((f) => f.detail?.outageStartedAt === start.at && f.detail?.status === "estimate");
    const firstScore = first ? scores.find((s) => s.detail?.forecastAt === first.at) : undefined;
    const verdict = firstScore?.detail?.verdict as string | undefined;
    return {
      startedAt: start.at,
      durationH: ended?.detail?.durationH as number | undefined,
      ranOut: exhausted !== undefined,
      forecast: first
        ? `At the start we forecast ${fmt(first.detail!.p05Hours as number)}–${fmt(first.detail!.p95Hours as number)} h of backup`
        : undefined,
      forecastVerdict:
        verdict === "covered"
          ? `it lasted ${fmt(firstScore!.detail!.actualHours as number)} h: within the forecast`
          : verdict === "missed_high"
            ? `it lasted only ${fmt(firstScore!.detail!.actualHours as number)} h: shorter than forecast`
            : verdict === "missed_low"
              ? `it lasted ${fmt(firstScore!.detail!.actualHours as number)} h: longer than forecast`
              : verdict === "consistent_censored"
                ? "the grid returned before the battery ran out"
                : verdict === "contradicted_censored"
                  ? "the battery outlasted the forecast range"
                  : undefined,
      evidenceSeqs: [start.seq, ended?.seq, exhausted?.seq, first?.seq].filter((s): s is number => s !== undefined)
    };
  });

  const gapRecords = records.filter((r) => r.kind === "gap") as Array<Extract<LogRecord, { kind: "gap" }>>;
  const gapHours = gapRecords.reduce((sum, g) => sum + Math.max(0, Date.parse(g.to) - Date.parse(g.from)), 0) / 3_600_000;
  const evicted = records.filter((r) => r.kind === "evicted").at(-1) as Extract<LogRecord, { kind: "evicted" }> | undefined;
  const evidenceGaps: string[] = [];
  if (gapRecords.length > 0) {
    evidenceGaps.push(`${gapRecords.length} recorded interruption(s) in measurements, ${fmt(gapHours)} hours in total.`);
  }
  if (evicted) {
    evidenceGaps.push(`${evicted.cumulativeEvictedRecords} old records were deleted to stay within storage limits (${evicted.cumulativeUnacknowledgedEvicted} of them before they were copied off the device).`);
  }
  for (const { a } of assessments.filter((x) => x.a.status === "insufficient_evidence")) {
    evidenceGaps.push(`Outage ending ${day(a.windowEnd || a.windowStart)} could not be used: ${a.reasons.filter((r) => r in PLAIN_REASONS).map(plainReason).join("; ")}.`);
  }
  if (!profile) {
    evidenceGaps.push("No battery profile was recorded, so no capacity can be stated.");
  }
  if (evidenceGaps.length === 0) {
    evidenceGaps.push("No gaps recorded.");
  }

  const outcomes = byEvent("intelligence.shadow_recommendation_outcome");
  const advice = byEvent("intelligence.shadow_recommendation").map((r) => {
    const outcome = outcomes.find((o) => o.detail?.id === r.detail?.id);
    return {
      at: r.at,
      text: String(r.detail?.wouldAdvise ?? ""),
      outcome: outcome ? String(outcome.detail?.result ?? "").replaceAll("_", " ") : undefined,
      evidenceSeq: r.seq
    };
  });

  const scoredUncensored = scores.filter((s) => s.detail?.censored === false);
  const first = records[0];
  const last = records.at(-1);
  return {
    schema: HEALTH_REPORT_SCHEMA,
    simulated,
    siteId: meta.siteId,
    deviceId: meta.deviceId,
    evidence: {
      firstSeq: first?.seq ?? 0,
      lastSeq: last?.seq ?? 0,
      headHash: last?.seal?.hash ?? "",
      keyId: meta.keyId,
      records: records.length
    },
    period: { from: first?.recordedAt ?? "", to: last?.recordedAt ?? "" },
    battery: profile
      ? {
          assetId: profile.assetId,
          chemistry: profile.chemistry,
          nominalCapacityAh: profile.nominalCapacityAh,
          nominalEnergyKwh: nominalKwh!,
          sensor: `current sensor ±${profile.currentSensor.gainErrorPct}% ±${profile.currentSensor.offsetA} A (${profile.currentSensor.provenance})`,
          evidenceSeq: profileEvent!.seq
        }
      : undefined,
    headline,
    conditions,
    trend,
    outages,
    forecastAccuracy: {
      scored: scores.length,
      withinRange: scoredUncensored.filter((s) => s.detail?.verdict === "covered").length,
      outsideRange: scoredUncensored.filter((s) => s.detail?.verdict !== "covered").length,
      gridReturnedFirst: scores.filter((s) => s.detail?.censored === true).length
    },
    evidenceGaps,
    advice,
    limitations: simulated
      ? ["ALL DATA IN THIS REPORT IS SIMULATED. It demonstrates the method; it describes no real battery.", ...LIMITATIONS]
      : [...LIMITATIONS]
  };
}

// ---------------------------------------------------------------- HTML ----

const esc = (value: unknown): string =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export interface ReportVerificationSummary {
  ok: boolean;
  lines: string[];
}

export function renderHealthReportHtml(report: HealthReport, verification?: ReportVerificationSummary): string {
  const h = report.headline;
  const bar =
    h.relativeToRatedPct === undefined
      ? ""
      : `<div class="bar"><div class="range" style="left:${Math.min(100, h.relativeToRatedPct.p05)}%;width:${Math.max(1, Math.min(100, h.relativeToRatedPct.p95) - Math.min(100, h.relativeToRatedPct.p05))}%"></div><div class="mid" style="left:${Math.min(100, h.relativeToRatedPct.p50)}%"></div><span class="l0">0%</span><span class="l100">100% of rated</span></div>`;
  const rows = <T,>(items: T[], render: (item: T) => string, empty: string): string =>
    items.length === 0 ? `<tr><td colspan="3" class="muted">${esc(empty)}</td></tr>` : items.map(render).join("");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Battery health report · ${esc(report.siteId)}</title>
<style>
@page { size: A4; margin: 12mm; }
body { font: 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1d2430; max-width: 190mm; margin: 0 auto; padding: 12px; }
h1 { font-size: 20px; margin: 0; } h2 { font-size: 13px; margin: 14px 0 4px; text-transform: uppercase; letter-spacing: .04em; color: #4a5568; }
.sim { background: #fde68a; border: 2px solid #b45309; color: #78350f; font-weight: 700; padding: 6px 10px; margin: 8px 0; text-align: center; letter-spacing: .08em; }
.head { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 2px solid #1d2430; padding-bottom: 6px; }
.headline { font-size: 15px; background: #f1f5f9; border-left: 4px solid #0f766e; padding: 8px 12px; margin: 10px 0 4px; }
.bar { position: relative; height: 16px; background: #e2e8f0; border-radius: 3px; margin: 6px 0 18px; }
.bar .range { position: absolute; top: 0; bottom: 0; background: #5eead4; border-radius: 3px; }
.bar .mid { position: absolute; top: -3px; bottom: -3px; width: 2px; background: #0f766e; }
.bar span { position: absolute; top: 18px; font-size: 10px; color: #64748b; } .l0 { left: 0; } .l100 { right: 0; }
table { width: 100%; border-collapse: collapse; } td, th { text-align: left; padding: 2px 6px 2px 0; vertical-align: top; border-bottom: 1px solid #edf2f7; }
th { font-weight: 600; color: #4a5568; } .muted { color: #64748b; } .seq { color: #94a3b8; font-size: 10px; white-space: nowrap; }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 0 18px; }
.verify { border: 1px solid ${verification?.ok === false ? "#b91c1c" : "#0f766e"}; padding: 6px 10px; margin-top: 10px; }
.mono { font-family: ui-monospace, Consolas, monospace; font-size: 10px; word-break: break-all; }
ul { margin: 2px 0; padding-left: 16px; }
</style></head><body>
<div class="head"><h1>Battery health report</h1><div class="muted">${esc(report.siteId)} · device ${esc(report.deviceId)}</div></div>
${report.simulated ? '<div class="sim">SIMULATED DATA — DEMONSTRATION ONLY — DESCRIBES NO REAL BATTERY</div>' : ""}
<div class="muted">Evidence period ${esc(day(report.period.from))} to ${esc(day(report.period.to))}${report.battery ? ` · ${esc(report.battery.chemistry)} battery rated ${esc(report.battery.nominalCapacityAh)} Ah (about ${esc(fmt(report.battery.nominalEnergyKwh))} kWh)` : ""}</div>
<h2>Measured capacity</h2>
<div class="headline">${esc(h.text)}</div>${bar}
${report.conditions ? `<div>${esc(report.conditions.text)}</div>` : ""}
<div class="cols">
<div><h2>Trend</h2><table><tr><th>When</th><th>Result</th><th></th></tr>${rows(report.trend, (t) => `<tr><td>${esc(day(t.date))}</td><td>${esc(t.result)}</td><td class="seq">#${t.evidenceSeq}</td></tr>`, "No outages assessed yet.")}</table></div>
<div><h2>Outages and backup time</h2><table><tr><th>Started</th><th>What happened</th><th></th></tr>${rows(report.outages, (o) => `<tr><td>${esc(day(o.startedAt))}${o.durationH !== undefined ? `<br><span class="muted">${esc(fmt(o.durationH))} h</span>` : ""}</td><td>${o.ranOut ? "Battery ran out. " : ""}${esc(o.forecast ?? "No forecast possible")}${o.forecastVerdict ? `; ${esc(o.forecastVerdict)}` : ""}.</td><td class="seq">#${esc(o.evidenceSeqs[0] ?? "")}</td></tr>`, "No outages recorded.")}</table>
<div class="muted">Forecasts checked: ${report.forecastAccuracy.withinRange} of ${report.forecastAccuracy.withinRange + report.forecastAccuracy.outsideRange} within range; ${report.forecastAccuracy.gridReturnedFirst} ended early when the grid returned.</div></div>
</div>
<div class="cols">
<div><h2>Gaps in the evidence</h2><ul>${report.evidenceGaps.map((g) => `<li>${esc(g)}</li>`).join("")}</ul></div>
<div><h2>Advice Observe would have given</h2><ul>${report.advice.length === 0 ? '<li class="muted">None.</li>' : report.advice.slice(-4).map((a) => `<li>${esc(day(a.at))}: ${esc(a.text)}${a.outcome ? ` <span class="muted">(outcome: ${esc(a.outcome)})</span>` : ""}</li>`).join("")}</ul><div class="muted">Observe is read-only: it never acted on this advice.</div></div>
</div>
<h2>What this report does and does not prove</h2>
<ul>${report.limitations.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
${report.battery ? `<div class="muted">Measurement basis: ${esc(report.battery.sensor)}.</div>` : ""}
<div class="verify"><b>${verification ? (verification.ok ? "Verified" : "VERIFICATION FAILED") : "Not yet verified"}</b> · ${esc(report.evidence.records)} sealed records #${esc(report.evidence.firstSeq)}–#${esc(report.evidence.lastSeq)} · key ${esc(report.evidence.keyId)}
${verification ? `<ul>${verification.lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : ""}
<div class="mono">chain head ${esc(report.evidence.headHash)}</div>
<div class="muted">Anyone can re-check this offline with the evidence bundle and the device's public key: <span class="mono">npm run verify:observe -- bundle.json --public-key device.pub.pem --anchor anchor.json</span></div></div>
</body></html>
`;
}
