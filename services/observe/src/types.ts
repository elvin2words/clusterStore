import type { MeasurementSource } from "@clusterstore/contracts";

/**
 * Observe's canonical signal names. Units and sign conventions are fixed here
 * so that every source adapter maps into the same meaning.
 *
 * Sign convention: battery_current_a and battery_power_w are POSITIVE WHEN
 * CHARGING and NEGATIVE WHEN DISCHARGING (the most common BMS convention).
 * grid_power_w is positive when importing from the grid.
 */
export const OBSERVE_SIGNALS = {
  grid_available: { unit: "bool" },
  grid_voltage_v: { unit: "V" },
  grid_power_w: { unit: "W" },
  pv_power_w: { unit: "W" },
  load_power_w: { unit: "W" },
  critical_load_power_w: { unit: "W" },
  battery_voltage_v: { unit: "V" },
  battery_current_a: { unit: "A" },
  battery_power_w: { unit: "W" },
  battery_temperature_c: { unit: "degC" },
  battery_soc_pct: { unit: "pct" },
  generator_running: { unit: "bool" }
} as const;

export type ObserveSignalName = keyof typeof OBSERVE_SIGNALS;

/**
 * - good: passed every check.
 * - suspect: plausible but questionable (e.g. ageing, soft-range breach).
 * - bad: must not be used by estimators (missing, non-finite, out of range, stale).
 */
export type QualityFlag = "good" | "suspect" | "bad";

export interface SignalReading {
  signal: string;
  value: number | boolean | null;
  unit: string;
  source: MeasurementSource;
  quality: QualityFlag;
  reasons?: string[];
}

export interface SourceSnapshot {
  sourceId: string;
  /** True for replayed synthetic data and simulators. Shown on every surface. */
  simulated: boolean;
  /** When the values were sampled (device or replay time, not log time). */
  sampledAt: string;
  readings: SignalReading[];
}

export type LogRecordBody =
  | ({ kind: "sample" } & SourceSnapshot)
  | {
      kind: "gap";
      sourceId: string;
      /** Last time data was known good for this source. */
      from: string;
      /** First time data was good again. */
      to: string;
      reason: "source_error" | "late_sample" | "observer_offline";
      detail?: string;
    }
  | { kind: "event"; event: string; at: string; detail?: Record<string, unknown> }
  | {
      /** Storage budget forced deletion of old records; never silent. */
      kind: "evicted";
      fromSeq: number;
      toSeq: number;
      /** How many of the evicted records had not been acknowledged by UtilityCore. */
      unacknowledgedCount: number;
      /**
       * Running totals since the log was created. Older eviction markers can
       * themselves be evicted, so the latest marker always carries the total.
       */
      cumulativeEvictedRecords: number;
      cumulativeUnacknowledgedEvicted: number;
    };

export type LogRecord = LogRecordBody & {
  /** Strictly increasing, never reused, survives restarts. */
  seq: number;
  /** Wall-clock time the record was written locally. */
  recordedAt: string;
  /** Evidence seal, written in the same line as the record (Milestone 4). */
  seal?: RecordSeal;
};

/** Previous-hash value for the first sealed record of a chain. */
export const GENESIS_HASH = "0".repeat(64);

/**
 * Hash-chain link plus a per-device Ed25519 signature over the hash.
 * hash = sha256(canonical({schema, deviceId, prev, record-without-seal})).
 */
export interface RecordSeal {
  alg: "ed25519-sha256";
  keyId: string;
  prev: string;
  hash: string;
  sig: string;
}

export interface RecordSealer {
  seal(record: LogRecord, prevHash: string): RecordSeal;
}
