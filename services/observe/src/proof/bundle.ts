/**
 * Evidence bundle: the sealed records, the report built from them, and the
 * device's public key, in one JSON file that can be checked offline.
 *
 * The offline verifier checks three things, in order:
 * 1. chain: every record's hash, link and signature, plus the off-device anchor;
 * 2. report: rebuilding the report from the records gives exactly the report shipped;
 * 3. analysis: re-running the estimator on the sealed raw measurements gives
 *    exactly the sealed capacity results (the conclusions follow from the data).
 */
import { OutageAnalyzer } from "../intelligence/outage-analyzer.ts";
import type { BatteryEvidenceProfile } from "../intelligence/capacity.ts";
import type { SampleLog } from "../store/sample-log.ts";
import type { LogRecord } from "../types.ts";
import { GENESIS_HASH } from "../types.ts";
import { canonicalJson, keyFingerprint, verifyChain, type ChainVerification, type EvidenceAnchor } from "./evidence.ts";
import { buildHealthReport, type HealthReport, type ReportVerificationSummary } from "./report.ts";

export const BUNDLE_SCHEMA = "clusterstore.evidence-bundle/1";

export interface EvidenceBundle {
  schema: typeof BUNDLE_SCHEMA;
  simulated: boolean;
  siteId: string;
  deviceId: string;
  /** Convenience copy only: a verifier should use a key obtained independently. */
  publicKeyPem: string;
  keyId: string;
  records: LogRecord[];
  report: HealthReport;
}

export async function exportEvidenceBundle(options: {
  log: SampleLog;
  siteId: string;
  deviceId: string;
  publicKeyPem: string;
}): Promise<EvidenceBundle> {
  const records: LogRecord[] = [];
  let from = Math.max(1, options.log.tailSeq());
  for (;;) {
    const page = await options.log.read(from, 5_000);
    if (page.length === 0) break;
    records.push(...page);
    from = page.at(-1)!.seq + 1;
  }
  const keyId = keyFingerprint(options.publicKeyPem);
  return {
    schema: BUNDLE_SCHEMA,
    simulated: records.some((r) => r.kind === "sample" && r.simulated),
    siteId: options.siteId,
    deviceId: options.deviceId,
    publicKeyPem: options.publicKeyPem,
    keyId,
    records,
    report: buildHealthReport(records, { siteId: options.siteId, deviceId: options.deviceId, keyId })
  };
}

export interface BundleFinding {
  check: "chain" | "key" | "report" | "analysis";
  severity: "fail" | "warn" | "info";
  code: string;
  message: string;
  seqs?: number[];
}

export interface BundleVerification {
  ok: boolean;
  chain: ChainVerification;
  reportMatches: boolean;
  analysis: { reproduced: number; mismatched: number; notReproduced: number; skipped: boolean };
  findings: BundleFinding[];
}

export function verifyEvidenceBundle(
  bundle: EvidenceBundle,
  options: { publicKeyPem?: string; anchor?: EvidenceAnchor } = {}
): BundleVerification {
  const findings: BundleFinding[] = [];
  if (!options.publicKeyPem) {
    findings.push({
      check: "key",
      severity: "warn",
      code: "public_key_from_bundle",
      message: "No independent public key supplied: this only proves the bundle is self-consistent, not that this device made it."
    });
  }
  if (!options.anchor) {
    findings.push({
      check: "chain",
      severity: "warn",
      code: "no_anchor",
      message: "No off-device anchor supplied: removal of the newest records cannot be detected."
    });
  }
  const chain = verifyChain(bundle.records, {
    deviceId: bundle.deviceId,
    publicKeyPem: options.publicKeyPem ?? bundle.publicKeyPem,
    anchor: options.anchor
  });
  for (const finding of chain.findings) {
    findings.push({ check: "chain", severity: finding.severity, code: finding.code, message: `${finding.message} (${finding.count} record(s))`, seqs: finding.seqs });
  }

  const rebuilt = buildHealthReport(bundle.records, {
    siteId: bundle.siteId,
    deviceId: bundle.deviceId,
    keyId: keyFingerprint(options.publicKeyPem ?? bundle.publicKeyPem)
  });
  const reportMatches = canonicalJson(rebuilt) === canonicalJson(bundle.report);
  if (!reportMatches) {
    findings.push({
      check: "report",
      severity: "fail",
      code: "report_mismatch",
      message: "The report does not match what the sealed records say (the report was edited, or made with another key)."
    });
  }

  const analysis = reproduceAnalysis(bundle.records);
  if (analysis.skipped) {
    findings.push({ check: "analysis", severity: "info", code: "analysis_partial_history", message: "Bundle does not start at the beginning of the chain; results that need earlier records were not re-run." });
  }
  if (analysis.mismatched > 0) {
    findings.push({ check: "analysis", severity: "fail", code: "analysis_mismatch", message: `${analysis.mismatched} sealed capacity result(s) differ from a re-run on the sealed measurements.` });
  }
  if (analysis.notReproduced > 0 && !analysis.skipped) {
    findings.push({ check: "analysis", severity: "fail", code: "analysis_not_reproduced", message: `${analysis.notReproduced} sealed capacity result(s) could not be reproduced from the sealed measurements.` });
  }

  return {
    ok: findings.every((finding) => finding.severity !== "fail"),
    chain,
    reportMatches,
    analysis,
    findings
  };
}

/** Re-runs the estimator over the sealed samples and compares with the sealed results. */
export function reproduceAnalysis(records: LogRecord[]): BundleVerification["analysis"] {
  const sealed = records.filter((r) => r.kind === "event" && r.event === "intelligence.capacity_assessed") as Array<
    Extract<LogRecord, { kind: "event" }>
  >;
  const skipped = records[0]?.seal?.prev !== GENESIS_HASH;
  // Mirror the runtime exactly: each process start builds a fresh analyzer
  // from the battery profile it seals right after observer_started.
  let analyzer: OutageAnalyzer | undefined;
  const recomputed: string[] = [];
  for (const record of records) {
    if (record.kind === "event" && record.event === "observer_started") {
      analyzer = undefined;
      continue;
    }
    if (record.kind === "event" && record.event === "evidence.battery_profile") {
      analyzer = new OutageAnalyzer({ profile: record.detail!.profile as BatteryEvidenceProfile });
      continue;
    }
    if (!analyzer) continue;
    analyzer.ingest(record);
    if (record.kind === "event" && record.event === "replay_finished") {
      analyzer.finalize();
    }
    for (const event of analyzer.drainEvents()) {
      if (event.event === "capacity_assessed") recomputed.push(canonicalJson(event.detail));
    }
  }
  let reproduced = 0;
  let mismatched = 0;
  let notReproduced = 0;
  const remaining = [...recomputed];
  for (const record of sealed) {
    const expected = canonicalJson(record.detail);
    const index = remaining.indexOf(expected);
    if (index >= 0) {
      reproduced += 1;
      remaining.splice(index, 1);
    } else if (remaining.length > 0) {
      mismatched += 1;
      remaining.shift();
    } else {
      notReproduced += 1;
    }
  }
  return { reproduced, mismatched, notReproduced, skipped };
}

export function verificationSummary(verification: BundleVerification): ReportVerificationSummary {
  const c = verification.chain;
  const lines = [
    c.ok
      ? `Hash chain and Ed25519 signatures intact for all ${c.records} records${c.startsAtGenesis ? " from the first record" : ""}.`
      : `Chain problems: ${c.findings.filter((f) => f.severity === "fail").map((f) => f.code).join(", ")}.`,
    c.anchorChecked ? "Matches the off-device anchor: no newer records were removed before it." : "Off-device anchor not checked.",
    verification.reportMatches ? "This report is exactly what the sealed records say." : "This report does NOT match the sealed records.",
    verification.analysis.mismatched === 0 && verification.analysis.notReproduced === 0
      ? `Capacity results re-computed from the raw measurements: ${verification.analysis.reproduced} of ${verification.analysis.reproduced} match.`
      : `Capacity results not reproduced (${verification.analysis.mismatched} differ, ${verification.analysis.notReproduced} missing).`
  ];
  return { ok: verification.ok, lines };
}
