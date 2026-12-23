import type { MeasurementSource } from "@clusterstore/contracts";
import type { QualityFlag, SignalReading, SourceSnapshot } from "../types.ts";

/**
 * A read-only source of site measurements.
 *
 * THIS INTERFACE HAS NO WRITE PATH, AND THAT IS DELIBERATE. ClusterStore Observe
 * cannot command equipment. Implementations must not expose methods that
 * write, send, set, command or isolate anything. tests/observe.test.mjs
 * audits every source class for such methods.
 */
export interface ObserveSource {
  readonly id: string;
  readonly simulated: boolean;
  read(): Promise<SourceSnapshot>;
  close?(): Promise<void>;
}

export interface PlausibilityRule {
  /** Outside this range the reading is physically implausible: quality bad. */
  hard?: [number, number];
  /** Outside this range the reading is unusual for this site: quality suspect. */
  soft?: [number, number];
}

export function assessReading(
  signal: string,
  unit: string,
  source: MeasurementSource,
  value: number | boolean | null | undefined,
  rule: PlausibilityRule = {}
): SignalReading {
  const reasons: string[] = [];
  let quality: QualityFlag = "good";
  if (value === null || value === undefined) {
    return { signal, unit, source, value: null, quality: "bad", reasons: ["missing"] };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { signal, unit, source, value: null, quality: "bad", reasons: ["non_finite"] };
    }
    if (rule.hard && (value < rule.hard[0] || value > rule.hard[1])) {
      quality = "bad";
      reasons.push("out_of_hard_range");
    } else if (rule.soft && (value < rule.soft[0] || value > rule.soft[1])) {
      quality = "suspect";
      reasons.push("out_of_soft_range");
    }
  }
  return reasons.length > 0
    ? { signal, unit, source, value, quality, reasons }
    : { signal, unit, source, value, quality };
}

const FORBIDDEN_METHOD = /^(write|send|set|command|isolate|force|dispatch|transmit)/i;

/** Lists methods on an object (own and inherited) whose names suggest a write path. */
export function writeLikeMethods(target: object): string[] {
  const found = new Set<string>();
  let proto: object | null = target;
  while (proto && proto !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (typeof descriptor?.value === "function" && FORBIDDEN_METHOD.test(name)) {
        found.add(name);
      }
    }
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  return [...found];
}
