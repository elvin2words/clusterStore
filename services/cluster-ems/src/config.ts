import type {
  AssetCapabilityProfile,
  AuthorizationRole,
  CommandType,
  DispatchStrategy
} from "@clusterstore/contracts";

export interface StartupSequencerConfig {
  voltageMatchWindowMv: number;
  prechargeTimeoutMs: number;
  contactorSettleTimeoutMs: number;
  balancingTimeoutMs: number;
  balancingMaxCurrentA: number;
  startupTimeoutMs: number;
  minNodesForDispatch: number;
}

export interface RemoteCommandPolicy {
  maxCommandTtlMs: number;
  maxChargeOverrideCurrentA: number;
  maxDischargeOverrideCurrentA: number;
  allowedRolesByType: Partial<Record<CommandType, AuthorizationRole[]>>;
}

export interface ClusterEmsConfig {
  siteId: string;
  clusterId: string;
  aggregateCapacityKwh: number;
  maxChargeCurrentPerNodeA: number;
  maxDischargeCurrentPerNodeA: number;
  equalizationWindowPct: number;
  controlLoopIntervalMs: number;
  telemetryIntervalMs: number;
  supervisionTimeoutMs: number;
  defaultDispatchStrategy: DispatchStrategy;
  /**
   * Consecutive failed control cycles after which the EMS latches fail-safe and
   * permanently stops kicking the hardware watchdog (until process restart).
   * Defaults to 3.
   */
  maxConsecutiveCycleFailures?: number;
  startup: StartupSequencerConfig;
  remoteCommands: RemoteCommandPolicy;
  /**
   * What each node can physically do, keyed by nodeId. Nodes without a
   * profile are treated as observable (never commanded). See
   * docs/adr/0001-power-topology.md.
   */
  assetProfiles?: AssetCapabilityProfile[];
}
