/**
 * Tampering cases for the verifier tests and the demo. Each returns a
 * modified deep copy; none of this is reachable from the runtime.
 */
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import type { EvidenceBundle } from "../proof/bundle.ts";
import { EVIDENCE_SCHEMA, keyFingerprint, recordHash } from "../proof/evidence.ts";
import { buildHealthReport } from "../proof/report.ts";
import { GENESIS_HASH, type LogRecord } from "../types.ts";

const clone = (bundle: EvidenceBundle): EvidenceBundle => JSON.parse(JSON.stringify(bundle)) as EvidenceBundle;

function outageSampleIndexes(bundle: EvidenceBundle): number[] {
  return bundle.records
    .map((record, index) => ({ record, index }))
    .filter(
      ({ record }) =>
        record.kind === "sample" &&
        record.readings.some((r) => r.signal === "grid_available" && r.value === false) &&
        record.readings.some((r) => r.signal === "battery_current_a" && typeof r.value === "number" && r.value < -1)
    )
    .map(({ index }) => index);
}

/** Make the battery look better: inflate one discharge-current reading. */
export function editMeasurement(bundle: EvidenceBundle): EvidenceBundle {
  const copy = clone(bundle);
  const indexes = outageSampleIndexes(copy);
  const record = copy.records[indexes[Math.floor(indexes.length / 2)]!]!;
  if (record.kind === "sample") {
    const reading = record.readings.find((r) => r.signal === "battery_current_a")!;
    reading.value = Math.round((reading.value as number) * 1.2 * 1000) / 1000;
  }
  return copy;
}

/** Edit the headline number in the report only. */
export function editReport(bundle: EvidenceBundle): EvidenceBundle {
  const copy = clone(bundle);
  if (copy.report.headline.energyKwh) {
    copy.report.headline.energyKwh.p50 += 1;
  }
  copy.report.headline.text = copy.report.headline.text.replace(/about [\d.]+ kWh/, "about 99.9 kWh");
  return copy;
}

/** Delete one record from the middle of an outage. */
export function removeRecord(bundle: EvidenceBundle): EvidenceBundle {
  const copy = clone(bundle);
  const indexes = outageSampleIndexes(copy);
  copy.records.splice(indexes[Math.floor(indexes.length / 3)]!, 1);
  return copy;
}

/** Swap two adjacent records. */
export function reorderRecords(bundle: EvidenceBundle): EvidenceBundle {
  const copy = clone(bundle);
  const indexes = outageSampleIndexes(copy);
  const i = indexes[Math.floor(indexes.length / 4)]!;
  [copy.records[i], copy.records[i + 1]] = [copy.records[i + 1]!, copy.records[i]!];
  return copy;
}

/** Drop everything from the last outage onwards (hide the latest result). */
export function truncateTail(bundle: EvidenceBundle): EvidenceBundle {
  const copy = clone(bundle);
  const lastOutage = copy.records.map((r) => r.kind === "event" && r.event === "intelligence.outage_started").lastIndexOf(true);
  copy.records = copy.records.slice(0, Math.max(1, lastOutage));
  copy.report = buildHealthReport(copy.records, { siteId: copy.siteId, deviceId: copy.deviceId, keyId: copy.keyId });
  return copy;
}

/**
 * The strongest forgery without the device key: inflate every discharge
 * current, then rebuild the whole chain and report with another key.
 */
export function forgeWithOtherKey(bundle: EvidenceBundle): EvidenceBundle {
  const copy = clone(bundle);
  for (const index of outageSampleIndexes(copy)) {
    const record = copy.records[index]!;
    if (record.kind === "sample") {
      const reading = record.readings.find((r) => r.signal === "battery_current_a")!;
      reading.value = Math.round((reading.value as number) * 1.15 * 1000) / 1000;
    }
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keyId = keyFingerprint(publicKey);
  let prev = copy.records[0]?.seal?.prev ?? GENESIS_HASH;
  copy.records = copy.records.map((record): LogRecord => {
    const hash = recordHash(record, copy.deviceId, prev);
    const sealed: LogRecord = {
      ...record,
      seal: {
        alg: "ed25519-sha256",
        keyId,
        prev,
        hash,
        sig: sign(null, Buffer.from(`${EVIDENCE_SCHEMA}\n${hash}`, "utf8"), privateKey).toString("base64")
      }
    };
    prev = hash;
    return sealed;
  });
  copy.publicKeyPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  copy.keyId = keyId;
  copy.report = buildHealthReport(copy.records, { siteId: copy.siteId, deviceId: copy.deviceId, keyId });
  return copy;
}

export const TAMPER_CASES = {
  "edited measurement": editMeasurement,
  "edited report claim": editReport,
  "removed record": removeRecord,
  "reordered records": reorderRecords,
  "truncated tail (latest outage hidden)": truncateTail,
  "measurements inflated and re-signed with another key": forgeWithOtherKey
} as const;
