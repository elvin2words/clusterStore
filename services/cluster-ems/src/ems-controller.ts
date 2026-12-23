import {
  canDispatch,
  canSwitch,
  createCapabilityRegistry,
  type CapabilityRegistry
} from "@clusterstore/contracts";
import type {
  ClusterAlert,
  ClusterMode,
  ClusterTelemetry,
  CommandAcknowledgement,
  DispatchAllocation,
  DispatchStrategy,
  ClusterFaultRecord,
  GridInverterState,
  InverterSetpoint,
  NodeCommandFrame,
  NodeStatusFrame,
  RemoteCommand
} from "@clusterstore/contracts";
import { allocateCurrent, buildNodeCommands } from "./dispatch.ts";
import { FaultManager } from "./fault-manager.ts";
import { StartupSequencer } from "./startup-sequencer.ts";
import type { CanBusPort } from "./adapters/can-bus.ts";
import type { ClusterEmsConfig } from "./config.ts";
import type { HmiPort } from "./adapters/hmi.ts";
import type { OperationalJournalPort } from "./adapters/journal.ts";
import type { GridInverterPort } from "./adapters/modbus.ts";
import type { WatchdogPort } from "./adapters/watchdog.ts";

type EquipmentLink = "node_bus" | "inverter";

class EquipmentIoError extends Error {
  public readonly source: EquipmentLink;
  public constructor(source: EquipmentLink, message: string) {
    super(message);
    this.name = "EquipmentIoError";
    this.source = source;
  }
}

function describeError(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function equipmentLinkFault(
  source: EquipmentLink,
  timestamp: string,
  detail: string
): ClusterFaultRecord {
  return source === "node_bus"
    ? {
        incidentKey: "equipment_link:node_bus",
        code: "communication_timeout",
        severity: "critical",
        source: "ems",
        firstObservedAt: timestamp,
        lastObservedAt: timestamp,
        message: `Node bus I/O failed: ${detail}`
      }
    : {
        incidentKey: "equipment_link:inverter",
        code: "modbus_fault",
        severity: "critical",
        source: "inverter",
        firstObservedAt: timestamp,
        lastObservedAt: timestamp,
        message: `Inverter I/O failed: ${detail}`
      };
}

/** Used only for telemetry when the inverter has never been read; marked stale. */
const UNKNOWN_INVERTER_STATE: GridInverterState = {
  acInputVoltageV: 0,
  acInputFrequencyHz: 0,
  acOutputVoltageV: 0,
  acOutputFrequencyHz: 0,
  acOutputLoadW: 0,
  dcBusVoltageV: 0,
  gridAvailable: false,
  solarGenerationW: 0,
  availableChargeCurrentA: 0,
  requestedDischargeCurrentA: 0,
  exportAllowed: false,
  tariffBand: "unavailable"
};

export interface ClockPort {
  now(): Date;
}

export interface ClusterEmsDependencies {
  config: ClusterEmsConfig;
  canBus: CanBusPort;
  inverter: GridInverterPort;
  hmi: HmiPort;
  watchdog: WatchdogPort;
  clock: ClockPort;
  journal: OperationalJournalPort;
}

function makeCommandAck(
  command: RemoteCommand,
  status: CommandAcknowledgement["status"],
  timestamp: string,
  appliedClusterMode: ClusterMode,
  reason?: string
): CommandAcknowledgement {
  return {
    commandId: command.id,
    idempotencyKey: command.idempotencyKey,
    status,
    timestamp,
    reason,
    appliedClusterMode
  };
}

export class ClusterEmsController {
  private readonly dependencies: ClusterEmsDependencies;
  private clusterMode: ClusterMode = "startup_equalization";
  private dispatchStrategy: DispatchStrategy;
  private maintenanceMode = false;
  private pendingAlerts: ClusterAlert[] = [];
  private lastTelemetry?: ClusterTelemetry;
  private cumulativeEnergyInKwh = 0;
  private cumulativeEnergyOutKwh = 0;
  private remoteOverride?:
    | {
        direction: "charge" | "discharge";
        currentA: number;
        expiresAt: string;
        targetNodeIds?: string[];
      }
    | undefined;
  private readonly faultManager = new FaultManager();
  private readonly startupSequencer: StartupSequencer;
  private startupCompleted = false;
  private consecutiveCycleFailures = 0;
  private failSafeLatched = false;
  private commandSequence = 0;
  private lastAcceptedRemoteSequence = 0;
  private readonly capabilities: CapabilityRegistry;
  private readonly reportedRefusals = new Set<string>();
  private lastInverterState?: GridInverterState;
  private lastNodes?: NodeStatusFrame[];
  private lastGoodAggregateSnapshot?:
    | {
        aggregateSocPct: number;
        aggregateCapacityKwh: number;
        availableEnergyKwh: number;
      }
    | undefined;

  public constructor(dependencies: ClusterEmsDependencies) {
    this.dependencies = dependencies;
    this.dispatchStrategy = dependencies.config.defaultDispatchStrategy;
    this.startupSequencer = new StartupSequencer(dependencies.config);
    this.capabilities = createCapabilityRegistry(dependencies.config.assetProfiles ?? []);
  }

  /**
   * Enforces what each asset can physically do before anything reaches the
   * node bus:
   * - dispatchable: commands pass unchanged.
   * - switchable: contactor and mode pass; per-node current setpoints are
   *   zeroed, because the asset cannot regulate its own current.
   * - observable / advisory: no command is sent at all.
   */
  private async applyControlAuthority(
    timestamp: string,
    commands: NodeCommandFrame[]
  ): Promise<NodeCommandFrame[]> {
    const permitted: NodeCommandFrame[] = [];
    for (const command of commands) {
      const profile = this.capabilities.profileFor(command.nodeId);
      if (canDispatch(profile)) {
        permitted.push(command);
        continue;
      }
      if (canSwitch(profile)) {
        if (command.chargeSetpointA !== 0 || command.dischargeSetpointA !== 0) {
          await this.recordRefusalOnce(
            timestamp,
            `dispatch:${command.nodeId}`,
            `Per-node current not sent to ${command.nodeId}: control authority is ${profile.controlAuthority}, not dispatchable.`
          );
        }
        permitted.push({ ...command, chargeSetpointA: 0, dischargeSetpointA: 0 });
        continue;
      }
      await this.recordRefusalOnce(
        timestamp,
        `command:${command.nodeId}`,
        `No command sent to ${command.nodeId}: control authority is ${profile.controlAuthority}.`
      );
    }
    return permitted;
  }

  private async recordRefusalOnce(timestamp: string, key: string, message: string): Promise<void> {
    if (this.reportedRefusals.has(key)) {
      return;
    }
    this.reportedRefusals.add(key);
    await this.dependencies.journal.record({
      siteId: this.dependencies.config.siteId,
      clusterId: this.dependencies.config.clusterId,
      timestamp,
      kind: "capability.refused",
      severity: "warning",
      message
    });
  }

  public async runCycle(): Promise<ClusterTelemetry> {
    const timestamp = this.dependencies.clock.now().toISOString();

    try {
      // Equipment I/O failures are external faults, not controller faults: a
      // controller that notices a lost inverter or node-bus link and drives
      // the commissioned safe state is healthy and must keep kicking the
      // watchdog, otherwise a field wiring fault becomes a reboot loop.
      const [nodesResult, inverterResult] = await Promise.allSettled([
        this.dependencies.canBus.readStatuses(),
        this.dependencies.inverter.readState()
      ]);
      const linkFaults = this.equipmentLinkFaults(timestamp, nodesResult, inverterResult);
      if (linkFaults.length > 0) {
        return await this.runEquipmentSafeCycle(
          timestamp,
          nodesResult.status === "fulfilled" ? nodesResult.value : undefined,
          inverterResult.status === "fulfilled" ? inverterResult.value : undefined,
          linkFaults
        );
      }
      const nodes = (nodesResult as PromiseFulfilledResult<NodeStatusFrame[]>).value;
      const inverterState = (inverterResult as PromiseFulfilledResult<GridInverterState>).value;
      this.lastInverterState = inverterState;
      this.lastNodes = nodes;

      const faultState = this.faultManager.evaluate(
        this.dependencies.config.siteId,
        this.dependencies.config.clusterId,
        timestamp,
        nodes,
        this.dependencies.config.supervisionTimeoutMs
      );

      for (const nodeId of faultState.isolatedNodeIds) {
        if (!canSwitch(this.capabilities.profileFor(nodeId))) {
          await this.recordRefusalOnce(
            timestamp,
            `isolate:${nodeId}`,
            `${nodeId} needs isolation but is not switchable by ClusterStore: manual action or its own protection is required.`
          );
          continue;
        }
        await this.equipmentIo("node_bus", () => this.dependencies.canBus.isolateNode(nodeId));
      }

      const commandSequence = this.nextCommandSequence();
      let nodeCommands: NodeCommandFrame[] = [];
      let combinedAlerts = [...faultState.alerts];
      let combinedFaults = [...faultState.activeFaults];
      let startupStatus: ClusterTelemetry["startupStatus"];

      if (this.maintenanceMode) {
        this.clusterMode = "maintenance";
        this.startupCompleted = false;
        this.startupSequencer.reset();
        nodeCommands = nodes.map((node) => ({
          nodeAddress: node.nodeAddress,
          nodeId: node.nodeId,
          mode: "cluster_isolated",
          chargeSetpointA: 0,
          dischargeSetpointA: 0,
          contactorCommandClosed: false,
          allowBalancing: false,
          supervisionTimeoutMs: this.dependencies.config.supervisionTimeoutMs,
          commandSequence
        }));
        await this.equipmentIo("inverter", () => this.dependencies.inverter.holdOpenBus());
      } else if (!this.startupCompleted) {
        const startupPlan = this.startupSequencer.step(
          timestamp,
          nodes,
          inverterState,
          commandSequence
        );
        this.clusterMode = startupPlan.failed
          ? "safe_shutdown"
          : "startup_equalization";
        startupStatus = startupPlan.startupStatus;
        nodeCommands = startupPlan.commands;
        combinedAlerts.push(...startupPlan.alerts);
        combinedFaults.push(...startupPlan.activeFaults);

        if (startupPlan.inverterAction === "precharge" && startupPlan.inverterPrechargeTargetV) {
          const targetV = startupPlan.inverterPrechargeTargetV;
          await this.equipmentIo("inverter", () =>
            this.dependencies.inverter.prechargeDcBus(targetV)
          );
        } else if (startupPlan.inverterAction === "hold_open") {
          await this.equipmentIo("inverter", () => this.dependencies.inverter.holdOpenBus());
        }

        if (startupPlan.ready) {
          this.startupCompleted = true;
          this.clusterMode = faultState.clusterDegraded ? "degraded" : "normal_dispatch";
        }
      } else {
        this.clusterMode = faultState.clusterDegraded ? "degraded" : "normal_dispatch";
        const dispatchAllocations = this.planDispatch(nodes, inverterState);
        nodeCommands = buildNodeCommands(
          nodes,
          dispatchAllocations,
          this.dependencies.config.supervisionTimeoutMs,
          commandSequence
        );
        const setpoint = this.toInverterSetpoint(dispatchAllocations);
        await this.equipmentIo("inverter", () =>
          this.dependencies.inverter.writeSetpoint(setpoint)
        );
      }

      const permittedCommands = await this.applyControlAuthority(timestamp, nodeCommands);
      await this.equipmentIo("node_bus", () =>
        this.dependencies.canBus.writeCommands(permittedCommands)
      );
      await this.recordAlerts(combinedAlerts);

      const telemetry = this.buildTelemetry(
        timestamp,
        nodes,
        inverterState,
        combinedFaults,
        startupStatus
      );

      this.pendingAlerts.push(...combinedAlerts);
      this.lastTelemetry = telemetry;

      await this.dependencies.hmi.render(telemetry, combinedAlerts);

      // Kick the hardware watchdog only after the whole cycle succeeded, so a
      // controller that fails every cycle stops kicking and gets reset.
      this.consecutiveCycleFailures = 0;
      if (!this.failSafeLatched) {
        await this.dependencies.watchdog.kick();
      }
      return telemetry;
    } catch (error) {
      if (error instanceof EquipmentIoError) {
        // A write to equipment failed mid-cycle: external fault, safe state,
        // controller still healthy.
        return await this.runEquipmentSafeCycle(
          timestamp,
          error.source === "node_bus" ? undefined : this.lastNodes,
          error.source === "inverter" ? undefined : this.lastInverterState,
          [equipmentLinkFault(error.source, timestamp, error.message)]
        );
      }
      const message =
        error instanceof Error ? error.message : "Unknown EMS runtime failure.";
      this.consecutiveCycleFailures += 1;
      const threshold = this.dependencies.config.maxConsecutiveCycleFailures ?? 3;
      if (!this.failSafeLatched && this.consecutiveCycleFailures >= threshold) {
        this.failSafeLatched = true;
        await this.dependencies.journal.record({
          siteId: this.dependencies.config.siteId,
          clusterId: this.dependencies.config.clusterId,
          timestamp,
          kind: "ems.fail_safe_latched",
          severity: "critical",
          message: `Watchdog kicking stopped after ${String(this.consecutiveCycleFailures)} consecutive failed cycles.`,
          metadata: { lastError: message }
        });
      }
      await this.dependencies.watchdog.triggerFailSafe(message);
      await this.dependencies.journal.record({
        siteId: this.dependencies.config.siteId,
        clusterId: this.dependencies.config.clusterId,
        timestamp,
        kind: "ems.fail_safe",
        severity: "critical",
        message,
        metadata: {
          clusterMode: this.clusterMode
        }
      });
      throw error;
    }
  }

  private equipmentLinkFaults(
    timestamp: string,
    nodesResult: PromiseSettledResult<NodeStatusFrame[]>,
    inverterResult: PromiseSettledResult<GridInverterState>
  ): ClusterFaultRecord[] {
    const faults: ClusterFaultRecord[] = [];
    if (nodesResult.status === "rejected") {
      faults.push(equipmentLinkFault("node_bus", timestamp, describeError(nodesResult.reason)));
    }
    if (inverterResult.status === "rejected") {
      faults.push(equipmentLinkFault("inverter", timestamp, describeError(inverterResult.reason)));
    }
    return faults;
  }

  private async equipmentIo(source: EquipmentLink, action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      throw new EquipmentIoError(source, describeError(error));
    }
  }

  /**
   * One cycle while an equipment link is down: drive the safe state on every
   * link that still works, keep fault records, and report. Startup is re-armed
   * so the full precharge/admission sequence runs again when links return; a
   * remote override is dropped and never resumed after a link loss.
   */
  private async runEquipmentSafeCycle(
    timestamp: string,
    nodes: NodeStatusFrame[] | undefined,
    inverterState: GridInverterState | undefined,
    linkFaults: ClusterFaultRecord[]
  ): Promise<ClusterTelemetry> {
    const enteringSafeState = this.clusterMode !== "safe_shutdown" || this.startupCompleted;
    this.clusterMode = "safe_shutdown";
    this.startupCompleted = false;
    this.startupSequencer.reset();
    this.remoteOverride = undefined;

    const faultState = this.faultManager.evaluate(
      this.dependencies.config.siteId,
      this.dependencies.config.clusterId,
      timestamp,
      nodes ?? [],
      this.dependencies.config.supervisionTimeoutMs,
      { siteFaults: linkFaults, nodesUnavailable: nodes === undefined }
    );
    const reason = linkFaults.map((fault) => fault.message).join(" ");

    const bestEffort = async (action: () => Promise<void>): Promise<void> => {
      try {
        await action();
      } catch {
        // The link is already reported as faulted; nothing more to do here.
      }
    };
    const commandSequence = this.nextCommandSequence();
    const knownNodes = (nodes ?? this.lastNodes ?? []).filter((node) =>
      canSwitch(this.capabilities.profileFor(node.nodeId))
    );
    await bestEffort(() =>
      this.dependencies.canBus.writeCommands(
        knownNodes.map((node) => ({
          nodeAddress: node.nodeAddress,
          nodeId: node.nodeId,
          mode: "cluster_isolated",
          chargeSetpointA: 0,
          dischargeSetpointA: 0,
          contactorCommandClosed: false,
          allowBalancing: false,
          supervisionTimeoutMs: this.dependencies.config.supervisionTimeoutMs,
          commandSequence
        }))
      )
    );
    await bestEffort(() => this.dependencies.inverter.holdOpenBus());
    if (enteringSafeState) {
      await bestEffort(() => this.dependencies.watchdog.triggerFailSafe(reason));
      await this.dependencies.journal.record({
        siteId: this.dependencies.config.siteId,
        clusterId: this.dependencies.config.clusterId,
        timestamp,
        kind: "ems.equipment_link_fault",
        severity: "critical",
        message: `Entered safe state on equipment link loss: ${reason}`,
        metadata: { incidentKeys: linkFaults.map((fault) => fault.incidentKey) }
      });
    }
    await this.recordAlerts(faultState.alerts);

    const telemetry = this.buildTelemetry(
      timestamp,
      nodes ?? [],
      inverterState ?? this.lastInverterState ?? UNKNOWN_INVERTER_STATE,
      faultState.activeFaults,
      undefined,
      true
    );
    this.pendingAlerts.push(...faultState.alerts);
    this.lastTelemetry = telemetry;
    await this.dependencies.hmi.render(telemetry, faultState.alerts);

    // The control loop itself ran correctly: keep the watchdog fed.
    this.consecutiveCycleFailures = 0;
    if (!this.failSafeLatched) {
      await this.dependencies.watchdog.kick();
    }
    return telemetry;
  }

  public async getSnapshot(): Promise<ClusterTelemetry> {
    if (!this.lastTelemetry) {
      return this.runCycle();
    }

    return this.lastTelemetry;
  }

  public async drainAlerts(): Promise<ClusterAlert[]> {
    const alerts = [...this.pendingAlerts];
    this.pendingAlerts = [];
    return alerts;
  }

  public async applyRemoteCommand(
    command: RemoteCommand
  ): Promise<CommandAcknowledgement> {
    const timestamp = this.dependencies.clock.now().toISOString();
    const issues = this.validateRemoteCommand(command);
    if (issues.length > 0) {
      await this.dependencies.journal.record({
        siteId: this.dependencies.config.siteId,
        clusterId: this.dependencies.config.clusterId,
        timestamp,
        kind: "command.rejected",
        severity: "warning",
        message: `Remote command ${command.type} rejected: ${issues.join(" ")}`,
        metadata: {
          commandId: command.id,
          requestedBy: command.requestedBy,
          issues
        }
      });
      return makeCommandAck(
        command,
        "rejected",
        timestamp,
        this.clusterMode,
        issues.join(" ")
      );
    }

    this.lastAcceptedRemoteSequence = command.sequence;

    switch (command.type) {
      case "set_dispatch_mode": {
        const nextMode = command.payload.dispatchStrategy;
        if (
          nextMode === "equal_current" ||
          nextMode === "soc_weighted" ||
          nextMode === "temperature_weighted"
        ) {
          this.dispatchStrategy = nextMode;
        }
        break;
      }
      case "set_maintenance_mode": {
        this.maintenanceMode = Boolean(command.payload.enabled);
        if (this.maintenanceMode) {
          this.remoteOverride = undefined;
        }
        break;
      }
      case "clear_fault_latch": {
        if (this.faultManager.activeIncidentCount() > 0) {
          return makeCommandAck(
            command,
            "rejected",
            timestamp,
            this.clusterMode,
            "Cannot clear latched faults while active incidents remain."
          );
        }
        // The only remotely clearable latch is a failed startup
        // (safe_shutdown before startup completed). A controller fail-safe
        // latch needs a process restart, by design. Anything else is not a
        // latch, and a no-op "clear" is rejected so the audit trail never
        // records a clear that did not happen.
        const startupLatched = !this.startupCompleted && this.clusterMode === "safe_shutdown";
        if (!startupLatched) {
          return makeCommandAck(
            command,
            "rejected",
            timestamp,
            this.clusterMode,
            this.failSafeLatched
              ? "Controller fail-safe latch requires a controller restart."
              : "No latched fault to clear."
          );
        }
        this.startupSequencer.reset();
        this.clusterMode = "startup_equalization";
        await this.dependencies.journal.record({
          siteId: this.dependencies.config.siteId,
          clusterId: this.dependencies.config.clusterId,
          timestamp,
          kind: "ems.fault_latch_cleared",
          severity: "warning",
          message: `Startup fault latch cleared by ${command.requestedBy}.`,
          metadata: { commandId: command.id, role: command.authorization.role }
        });
        break;
      }
      case "acknowledge_alarm": {
        const requestedKeys = Array.isArray(command.payload.incidentKeys)
          ? (command.payload.incidentKeys as unknown[]).filter(
              (key): key is string => typeof key === "string" && key.length > 0
            )
          : undefined;
        const result = this.faultManager.acknowledge(
          this.dependencies.config.siteId,
          this.dependencies.config.clusterId,
          timestamp,
          command.requestedBy,
          requestedKeys
        );
        if (requestedKeys && requestedKeys.length > 0 && result.unknownKeys.length === requestedKeys.length) {
          return makeCommandAck(
            command,
            "rejected",
            timestamp,
            this.clusterMode,
            `No active incident matches: ${result.unknownKeys.join(", ")}.`
          );
        }
        this.pendingAlerts.push(...result.alerts);
        await this.recordAlerts(result.alerts);
        break;
      }
      case "force_charge":
      case "force_discharge": {
        const currentA = Number(command.payload.currentA ?? 0);
        // The override itself always allocates equal current (see planDispatch);
        // the configured dispatch strategy is left untouched so it resumes
        // when the override expires.
        this.remoteOverride = {
          direction: command.type === "force_charge" ? "charge" : "discharge",
          currentA,
          expiresAt: command.expiresAt,
          targetNodeIds:
            command.target.nodeIds && command.target.nodeIds.length > 0
              ? command.target.nodeIds
              : undefined
        };
        break;
      }
    }

    await this.dependencies.journal.record({
      siteId: this.dependencies.config.siteId,
      clusterId: this.dependencies.config.clusterId,
      timestamp,
      kind: "command.applied",
      severity: "info",
      message: `Applied remote command ${command.type}.`,
      metadata: {
        commandId: command.id,
        requestedBy: command.requestedBy,
        role: command.authorization.role,
        sequence: command.sequence
      }
    });

    return makeCommandAck(command, "completed", timestamp, this.clusterMode);
  }

  private validateRemoteCommand(command: RemoteCommand): string[] {
    const issues: string[] = [];
    const nowMs = this.dependencies.clock.now().getTime();
    const createdAtMs = Date.parse(command.createdAt);
    const expiresAtMs = Date.parse(command.expiresAt);
    const authorizationIssuedAtMs = Date.parse(command.authorization.issuedAt);
    const authorizationExpiresAtMs = Date.parse(command.authorization.expiresAt);
    const ttlMs = expiresAtMs - nowMs;
    const allowedRoles =
      this.dependencies.config.remoteCommands.allowedRolesByType[command.type] ?? [];

    if (command.target.siteId !== this.dependencies.config.siteId) {
      issues.push("Command target site does not match this controller.");
    }

    if (command.target.clusterId !== this.dependencies.config.clusterId) {
      issues.push("Command target cluster does not match this controller.");
    }

    if (command.sequence <= this.lastAcceptedRemoteSequence) {
      issues.push("Command sequence is stale or out of order.");
    }

    if (!Number.isFinite(createdAtMs)) {
      issues.push("Command createdAt must be a valid timestamp.");
    }

    if (!Number.isFinite(expiresAtMs) || ttlMs <= 0) {
      issues.push("Command expiry must be in the future.");
    }

    if (ttlMs > this.dependencies.config.remoteCommands.maxCommandTtlMs) {
      issues.push("Command expiry exceeds the maximum allowed TTL.");
    }

    if (
      Number.isFinite(createdAtMs) &&
      Number.isFinite(expiresAtMs) &&
      createdAtMs >= expiresAtMs
    ) {
      issues.push("Command createdAt must be before expiresAt.");
    }

    if (!allowedRoles.includes(command.authorization.role)) {
      issues.push("Command role is not permitted for this action.");
    }

    if (!Number.isFinite(authorizationIssuedAtMs)) {
      issues.push("Command authorization issuedAt must be a valid timestamp.");
    } else if (authorizationIssuedAtMs > nowMs) {
      issues.push("Command authorization issuedAt cannot be in the future.");
    }

    if (!Number.isFinite(authorizationExpiresAtMs)) {
      issues.push("Command authorization expiresAt must be a valid timestamp.");
    } else if (authorizationExpiresAtMs <= nowMs) {
      issues.push("Command authorization has expired.");
    }

    if (
      Number.isFinite(authorizationIssuedAtMs) &&
      Number.isFinite(authorizationExpiresAtMs) &&
      authorizationIssuedAtMs >= authorizationExpiresAtMs
    ) {
      issues.push("Command authorization issuedAt must be before expiresAt.");
    }

    if (!command.authorization.scopes.includes(`cluster:${command.type}`)) {
      issues.push("Command authorization scope is missing.");
    }

    // Recovery and acknowledgement commands must stay available while the
    // cluster is starting up or latched in safe shutdown, otherwise a failed
    // startup could never be cleared remotely.
    const recoveryCommand =
      command.type === "set_maintenance_mode" ||
      command.type === "clear_fault_latch" ||
      command.type === "acknowledge_alarm";

    if (!this.startupCompleted && !recoveryCommand) {
      issues.push("Remote commands are blocked until startup equalization is complete.");
    }

    if (this.clusterMode === "safe_shutdown" && !recoveryCommand) {
      issues.push("Cluster is in safe shutdown and will not accept dispatch commands.");
    }

    // Capability checks: refuse what the targeted assets cannot physically do.
    if (
      (command.type === "force_charge" || command.type === "force_discharge") &&
      command.target.nodeIds &&
      command.target.nodeIds.length > 0
    ) {
      for (const nodeId of command.target.nodeIds) {
        const profile = this.capabilities.profileFor(nodeId);
        if (!canDispatch(profile)) {
          issues.push(
            `${nodeId} cannot regulate its own current (control authority: ${profile.controlAuthority}); per-node force commands need a dispatchable asset.`
          );
        }
      }
    }
    if (
      command.type === "set_dispatch_mode" &&
      (command.payload.dispatchStrategy === "soc_weighted" ||
        command.payload.dispatchStrategy === "temperature_weighted") &&
      !(this.dependencies.config.assetProfiles ?? []).some((profile) => canDispatch(profile))
    ) {
      issues.push(
        `${String(command.payload.dispatchStrategy)} needs at least one dispatchable asset; none is declared.`
      );
    }

    if (command.type === "force_charge") {
      const currentA = Number(command.payload.currentA ?? 0);
      if (
        !Number.isFinite(currentA) ||
        currentA <= 0 ||
        currentA > this.dependencies.config.remoteCommands.maxChargeOverrideCurrentA
      ) {
        issues.push("Force charge current exceeds the configured safe override window.");
      }
    }

    if (command.type === "force_discharge") {
      const currentA = Number(command.payload.currentA ?? 0);
      if (
        !Number.isFinite(currentA) ||
        currentA <= 0 ||
        currentA >
          this.dependencies.config.remoteCommands.maxDischargeOverrideCurrentA
      ) {
        issues.push(
          "Force discharge current exceeds the configured safe override window."
        );
      }
    }

    return issues;
  }

  private planDispatch(
    nodes: NodeStatusFrame[],
    inverterState: GridInverterState
  ): DispatchAllocation[] {
    if (this.clusterMode === "maintenance" || this.clusterMode === "safe_shutdown") {
      return [];
    }

    const remoteOverride = this.activeRemoteOverride();
    if (remoteOverride) {
      const targetNodes =
        remoteOverride.targetNodeIds && remoteOverride.targetNodeIds.length > 0
          ? nodes.filter((node) => remoteOverride.targetNodeIds!.includes(node.nodeId))
          : nodes;
      return allocateCurrent({
        strategy: "equal_current",
        direction: remoteOverride.direction,
        availableCurrentA: remoteOverride.currentA,
        nodes: targetNodes,
        maxCurrentPerNodeA:
          remoteOverride.direction === "charge"
            ? this.dependencies.config.maxChargeCurrentPerNodeA
            : this.dependencies.config.maxDischargeCurrentPerNodeA,
        supervisionTimeoutMs: this.dependencies.config.supervisionTimeoutMs
      });
    }

    if (inverterState.availableChargeCurrentA > 0 && inverterState.tariffBand !== "expensive") {
      return allocateCurrent({
        strategy: this.dispatchStrategy,
        direction: "charge",
        availableCurrentA: inverterState.availableChargeCurrentA,
        nodes,
        maxCurrentPerNodeA: this.dependencies.config.maxChargeCurrentPerNodeA,
        supervisionTimeoutMs: this.dependencies.config.supervisionTimeoutMs
      });
    }

    if (
      inverterState.requestedDischargeCurrentA > 0 ||
      inverterState.tariffBand === "expensive" ||
      !inverterState.gridAvailable
    ) {
      return allocateCurrent({
        strategy: this.dispatchStrategy,
        direction: "discharge",
        availableCurrentA: Math.max(
          inverterState.requestedDischargeCurrentA,
          inverterState.gridAvailable
            ? 0
            : this.dependencies.config.maxDischargeCurrentPerNodeA * nodes.length
        ),
        nodes,
        maxCurrentPerNodeA: this.dependencies.config.maxDischargeCurrentPerNodeA,
        supervisionTimeoutMs: this.dependencies.config.supervisionTimeoutMs
      });
    }

    return [];
  }

  private toInverterSetpoint(allocations: DispatchAllocation[]): InverterSetpoint {
    const aggregateChargeCurrentA = allocations.reduce(
      (sum, allocation) => sum + allocation.chargeCurrentA,
      0
    );
    const aggregateDischargeCurrentA = allocations.reduce(
      (sum, allocation) => sum + allocation.dischargeCurrentA,
      0
    );

    return {
      operatingMode:
        aggregateChargeCurrentA > 0
          ? "charge"
          : aggregateDischargeCurrentA > 0
            ? "discharge"
            : "idle",
      aggregateChargeCurrentA,
      aggregateDischargeCurrentA,
      exportLimitW: 0
    };
  }

  private buildTelemetry(
    timestamp: string,
    nodes: NodeStatusFrame[],
    inverterState: GridInverterState,
    activeFaults: ClusterTelemetry["activeFaults"],
    startupStatus?: ClusterTelemetry["startupStatus"],
    equipmentDataMissing = false
  ): ClusterTelemetry {
    const freshNodes = nodes.filter(
      (node) => node.heartbeatAgeMs < this.dependencies.config.supervisionTimeoutMs
    );
    const staleNodes = nodes.filter(
      (node) => node.heartbeatAgeMs >= this.dependencies.config.supervisionTimeoutMs
    );
    const nodesForSoc = freshNodes.filter(
      (node) => !node.maintenanceLockout && !node.serviceLockout
    );

    let aggregateCapacityKwh: number;
    let availableEnergyKwh: number;
    let aggregateSocPct: number;
    let socComputation: ClusterTelemetry["socComputation"];

    if (nodesForSoc.length > 0) {
      aggregateCapacityKwh = nodesForSoc.reduce(
        (sum, node) => sum + node.ratedCapacityKwh,
        0
      );
      availableEnergyKwh = nodesForSoc.reduce(
        (sum, node) => sum + (node.ratedCapacityKwh * node.socPct) / 100,
        0
      );
      aggregateSocPct =
        aggregateCapacityKwh <= 0 ? 0 : (availableEnergyKwh / aggregateCapacityKwh) * 100;
      socComputation = "fresh_nodes";
      this.lastGoodAggregateSnapshot = {
        aggregateSocPct,
        aggregateCapacityKwh,
        availableEnergyKwh
      };
    } else if (this.lastGoodAggregateSnapshot) {
      aggregateSocPct = this.lastGoodAggregateSnapshot.aggregateSocPct;
      aggregateCapacityKwh = this.lastGoodAggregateSnapshot.aggregateCapacityKwh;
      availableEnergyKwh = this.lastGoodAggregateSnapshot.availableEnergyKwh;
      socComputation = "last_good_snapshot";
    } else {
      aggregateCapacityKwh = this.dependencies.config.aggregateCapacityKwh;
      availableEnergyKwh = 0;
      aggregateSocPct = 0;
      socComputation = "configured_capacity_fallback";
    }

    const nodeEstimatedPowerW = freshNodes.reduce(
      (sum, node) => sum + (node.packCurrentMa / 1_000) * (node.packVoltageMv / 1_000),
      0
    );
    const authoritativePowerW =
      inverterState.meteredSitePowerW ?? nodeEstimatedPowerW;
    const chargePowerW = Math.max(0, authoritativePowerW);
    const dischargePowerW = Math.max(0, authoritativePowerW * -1);
    const powerMismatchW =
      inverterState.meteredSitePowerW === undefined
        ? undefined
        : Math.abs(inverterState.meteredSitePowerW - nodeEstimatedPowerW);
    const powerMismatchToleranceW =
      inverterState.meteredSitePowerW === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(500, Math.abs(inverterState.meteredSitePowerW) * 0.1);
    const hasPowerMismatch =
      powerMismatchW !== undefined && powerMismatchW > powerMismatchToleranceW;

    const hoursPerCycle = this.dependencies.config.controlLoopIntervalMs / 3_600_000;
    this.cumulativeEnergyInKwh += (chargePowerW / 1_000) * hoursPerCycle;
    this.cumulativeEnergyOutKwh += (dischargePowerW / 1_000) * hoursPerCycle;

    const dataQuality =
      equipmentDataMissing || staleNodes.length > 0
        ? "stale"
        : activeFaults.length > 0 || hasPowerMismatch
          ? "degraded"
          : "good";

    return {
      siteId: this.dependencies.config.siteId,
      clusterId: this.dependencies.config.clusterId,
      timestamp,
      clusterMode: this.clusterMode,
      dispatchStrategy: this.dispatchStrategy,
      aggregateSocPct,
      aggregateCapacityKwh,
      availableEnergyKwh,
      chargePowerW,
      dischargePowerW,
      cumulativeEnergyInKwh: Number(this.cumulativeEnergyInKwh.toFixed(3)),
      cumulativeEnergyOutKwh: Number(this.cumulativeEnergyOutKwh.toFixed(3)),
      dataQuality,
      socComputation,
      powerComputation:
        inverterState.meteredSitePowerW === undefined ? "node_estimate" : "site_meter",
      freshNodeCount: freshNodes.length,
      staleNodeCount: staleNodes.length,
      nodeEstimatedPowerW: Number(nodeEstimatedPowerW.toFixed(3)),
      meteredSitePowerW: inverterState.meteredSitePowerW,
      powerMismatchW:
        powerMismatchW === undefined ? undefined : Number(powerMismatchW.toFixed(3)),
      incidentCount: activeFaults.length,
      startupStatus,
      nodeSocBreakdown: nodes.map((node) => ({
        nodeId: node.nodeId,
        nodeAddress: node.nodeAddress,
        capacityKwh: node.ratedCapacityKwh,
        socPct: node.socPct,
        temperatureDeciC: node.temperatureDeciC,
        contactorClosed: node.contactorClosed,
        readyForConnection: node.readyForConnection,
        serviceLockout: node.serviceLockout,
        faultFlags: node.faultFlags,
        controlAuthority: this.capabilities.profileFor(node.nodeId).controlAuthority
      })),
      acOutputVoltageV: inverterState.acOutputVoltageV,
      acOutputFrequencyHz: inverterState.acOutputFrequencyHz,
      acOutputLoadW: inverterState.acOutputLoadW,
      solarGenerationW: inverterState.solarGenerationW,
      activeFaults
    };
  }

  private activeRemoteOverride():
    | {
        direction: "charge" | "discharge";
        currentA: number;
        targetNodeIds?: string[];
      }
    | undefined {
    if (!this.remoteOverride) {
      return undefined;
    }

    const now = this.dependencies.clock.now().getTime();
    const expiry = Date.parse(this.remoteOverride.expiresAt);
    if (Number.isNaN(expiry) || expiry <= now) {
      this.remoteOverride = undefined;
      return undefined;
    }

    return this.remoteOverride;
  }

  private async recordAlerts(alerts: ClusterAlert[]): Promise<void> {
    for (const alert of alerts) {
      await this.dependencies.journal.record({
        siteId: this.dependencies.config.siteId,
        clusterId: this.dependencies.config.clusterId,
        timestamp: alert.timestamp,
        kind: `alert.${alert.state}`,
        severity: alert.severity,
        message: alert.message,
        metadata: {
          code: alert.code,
          nodeId: alert.nodeId,
          incidentKey: alert.incidentKey
        }
      });
    }
  }

  private nextCommandSequence(): number {
    this.commandSequence = (this.commandSequence + 1) % 256;
    return this.commandSequence;
  }
}
