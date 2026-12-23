/**
 * Capability-aware asset model.
 *
 * Every energy asset declares what it can physically do. The software never
 * infers control capability from the fact that a command type exists. See
 * docs/adr/0001-power-topology.md: on a direct DC-parallel bus a node can
 * connect or isolate its pack, but it cannot regulate its own share of the
 * current, so it is `switchable` and not `dispatchable`.
 *
 * Unknown or undeclared assets resolve to `observable`, which means read only.
 */

export const CAPABILITY_PROFILE_VERSION = 1;

/**
 * Ordered from least to most authority; each level includes the ones before it.
 * - observable:   readings only; the software must never command it.
 * - advisory:     the software may publish limits or recommendations that the
 *                 asset or a human may honour (e.g. BMS CCL/DCL); no switching.
 * - switchable:   the software may connect or isolate it (contactor, breaker).
 * - dispatchable: the asset regulates its own current/power to a setpoint.
 */
export type ControlAuthority = "observable" | "advisory" | "switchable" | "dispatchable";

export const CONTROL_AUTHORITY_ORDER: readonly ControlAuthority[] = [
  "observable",
  "advisory",
  "switchable",
  "dispatchable"
];

export type AssetKind =
  | "battery"
  | "battery_node"
  | "inverter"
  | "site_meter"
  | "generator"
  | "pv"
  | "load"
  | "unknown";

export type AssetTopology =
  /** Pack on a shared DC bus behind a contactor; current divides by OCV and resistance. */
  | "dc_parallel_member"
  /** Pack behind its own bidirectional DC-DC converter. */
  | "converter_interfaced_dc"
  /** Battery system with its own inverter, coordinated on the AC side. */
  | "ac_coupled"
  /** Measurement point, not an energy store. */
  | "measurement_point"
  | "unknown";

/**
 * Where a value comes from:
 * - measured: our own sensor.
 * - device_reported: the asset's own electronics, e.g. a BMS SoC.
 * - estimated: computed by us.
 * - configured: typed in by a person, e.g. a nameplate value.
 */
export type MeasurementSource = "measured" | "device_reported" | "estimated" | "configured";

export type MeasurementConfidence = "high" | "medium" | "low" | "unknown";

export interface SignalDeclaration {
  /** Stable signal name, e.g. "pack_voltage", "pack_current", "soc", "ac_load_power". */
  signal: string;
  /** SI-style unit string, e.g. "V", "A", "W", "Wh", "degC", "pct", "bool". */
  unit: string;
  /** Nominal sampling period. */
  samplePeriodMs: number;
  source: MeasurementSource;
  confidence: MeasurementConfidence;
  /** Stated accuracy, when a datasheet or calibration gives one. */
  accuracy?: { absolute?: number; relativePct?: number; reference?: string };
}

export interface AssetLimits {
  maxChargeCurrentA?: number;
  maxDischargeCurrentA?: number;
  maxChargePowerW?: number;
  maxDischargePowerW?: number;
  minVoltageV?: number;
  maxVoltageV?: number;
  minTemperatureC?: number;
  maxTemperatureC?: number;
  /** Nameplate usable energy; a configured value, never evidence of health. */
  nameplateEnergyWh?: number;
}

export interface CapabilityValidation {
  /** Who or what validated the declared control authority, if anyone. */
  basis: "commissioning_test" | "datasheet" | "simulation" | "none";
  firmwareVersion?: string;
  validatedAt?: string;
  evidenceRef?: string;
}

export interface AssetCapabilityProfile {
  profileVersion: number;
  assetId: string;
  kind: AssetKind;
  topology: AssetTopology;
  controlAuthority: ControlAuthority;
  signals: SignalDeclaration[];
  limits: AssetLimits;
  validation: CapabilityValidation;
  manufacturer?: string;
  model?: string;
}

export function authorityAtLeast(
  authority: ControlAuthority,
  required: ControlAuthority
): boolean {
  return CONTROL_AUTHORITY_ORDER.indexOf(authority) >= CONTROL_AUTHORITY_ORDER.indexOf(required);
}

/** Can the asset regulate its own current or power to a setpoint? */
export function canDispatch(profile: Pick<AssetCapabilityProfile, "controlAuthority">): boolean {
  return profile.controlAuthority === "dispatchable";
}

/** May the software connect or isolate the asset? */
export function canSwitch(profile: Pick<AssetCapabilityProfile, "controlAuthority">): boolean {
  return authorityAtLeast(profile.controlAuthority, "switchable");
}

/** The safe default for an asset nobody has declared: read only. */
export function unknownAssetProfile(assetId: string): AssetCapabilityProfile {
  return {
    profileVersion: CAPABILITY_PROFILE_VERSION,
    assetId,
    kind: "unknown",
    topology: "unknown",
    controlAuthority: "observable",
    signals: [],
    limits: {},
    validation: { basis: "none" }
  };
}

/**
 * Physical consistency rules. A profile that breaks one of these is rejected
 * rather than silently downgraded, so a configuration mistake is visible.
 */
export function validateCapabilityProfile(value: unknown): string[] {
  const issues: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["Capability profile must be an object."];
  }
  const profile = value as Partial<AssetCapabilityProfile>;
  if (profile.profileVersion !== CAPABILITY_PROFILE_VERSION) {
    issues.push(`profileVersion must be ${String(CAPABILITY_PROFILE_VERSION)}.`);
  }
  if (typeof profile.assetId !== "string" || profile.assetId.length === 0) {
    issues.push("assetId must be a non-empty string.");
  }
  if (!CONTROL_AUTHORITY_ORDER.includes(profile.controlAuthority as ControlAuthority)) {
    issues.push("controlAuthority must be observable, advisory, switchable or dispatchable.");
  }
  const topologies: AssetTopology[] = [
    "dc_parallel_member",
    "converter_interfaced_dc",
    "ac_coupled",
    "measurement_point",
    "unknown"
  ];
  if (!topologies.includes(profile.topology as AssetTopology)) {
    issues.push("topology is not recognised.");
  }
  if (!Array.isArray(profile.signals)) {
    issues.push("signals must be an array.");
  } else {
    profile.signals.forEach((signal, index) => {
      if (typeof signal?.signal !== "string" || signal.signal.length === 0) {
        issues.push(`signals[${String(index)}].signal must be a non-empty string.`);
      }
      if (typeof signal?.unit !== "string" || signal.unit.length === 0) {
        issues.push(`signals[${String(index)}].unit must be a non-empty string.`);
      }
      if (typeof signal?.samplePeriodMs !== "number" || !(signal.samplePeriodMs > 0)) {
        issues.push(`signals[${String(index)}].samplePeriodMs must be > 0.`);
      }
      if (!["measured", "device_reported", "estimated", "configured"].includes(signal?.source)) {
        issues.push(`signals[${String(index)}].source is not recognised.`);
      }
      if (!["high", "medium", "low", "unknown"].includes(signal?.confidence)) {
        issues.push(`signals[${String(index)}].confidence is not recognised.`);
      }
    });
  }
  if (typeof profile.limits !== "object" || profile.limits === null) {
    issues.push("limits must be an object.");
  }
  if (typeof profile.validation !== "object" || profile.validation === null) {
    issues.push("validation must be an object.");
  }

  // Physics: a pack on a shared DC bus cannot regulate its own current.
  if (profile.topology === "dc_parallel_member" && profile.controlAuthority === "dispatchable") {
    issues.push(
      "A dc_parallel_member cannot be dispatchable: current divides by pack voltage and resistance (ADR 0001)."
    );
  }
  if (profile.topology === "measurement_point" && profile.controlAuthority !== "observable") {
    issues.push("A measurement_point can only be observable.");
  }
  if (profile.kind === "unknown" && profile.controlAuthority !== "observable") {
    issues.push("An asset of unknown kind can only be observable.");
  }
  if (profile.controlAuthority === "dispatchable" && profile.validation?.basis === "none") {
    issues.push("Dispatchable authority requires a validation basis other than none.");
  }
  return issues;
}

export interface CapabilityRegistry {
  profileFor(assetId: string): AssetCapabilityProfile;
  declared(assetId: string): boolean;
}

/** Builds a registry; throws if any declared profile is invalid or duplicated. */
export function createCapabilityRegistry(
  profiles: readonly AssetCapabilityProfile[] = []
): CapabilityRegistry {
  const byId = new Map<string, AssetCapabilityProfile>();
  for (const profile of profiles) {
    const issues = validateCapabilityProfile(profile);
    if (issues.length > 0) {
      throw new Error(
        `Invalid capability profile for ${String((profile as { assetId?: unknown }).assetId)}: ${issues.join(" ")}`
      );
    }
    if (byId.has(profile.assetId)) {
      throw new Error(`Duplicate capability profile for ${profile.assetId}.`);
    }
    byId.set(profile.assetId, profile);
  }
  return {
    profileFor: (assetId) => byId.get(assetId) ?? unknownAssetProfile(assetId),
    declared: (assetId) => byId.has(assetId)
  };
}
