import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { MqttTcpClient, type MqttTcpClientConfig } from "../../utilitycore-bridge/src/mqtt-client.ts";
import { renderObservePage } from "./page.ts";
import { AckCursor } from "./store/durable-file.ts";
import { SampleLog } from "./store/sample-log.ts";
import { assertRtuPassive } from "./sources/listen-only.ts";
import { ModbusTcpObserveSource, type ModbusTcpObserveSourceConfig } from "./sources/modbus-read-only.ts";
import { ReplayExhaustedError, ReplaySource } from "./sources/replay.ts";
import type { ObserveSource } from "./sources/source.ts";
import { ObserveUplink, type UplinkTransport } from "./uplink/uplink.ts";
import type { LogRecord, QualityFlag, SourceSnapshot } from "./types.ts";
import type { BatteryEvidenceProfile } from "./intelligence/capacity.ts";
import { OutageAnalyzer } from "./intelligence/outage-analyzer.ts";
import { Ed25519RecordSealer } from "./proof/evidence.ts";
import { exportEvidenceBundle, verificationSummary, verifyEvidenceBundle, type EvidenceBundle } from "./proof/bundle.ts";
import { renderHealthReportHtml } from "./proof/report.ts";

/**
 * ClusterStore Observe runtime profile.
 *
 * Structural guarantees (tests/observe.test.mjs checks each one):
 * - no command path: the config may not contain command, authorizer or ledger
 *   sections, the runtime has no command handler, and the only MQTT
 *   subscription is the ingest-ack topic;
 * - sources are read-only (no write methods; Modbus 0x03 and 0x04 only);
 * - the HTTP API is GET-only.
 */
export interface ObserveConfig {
  profile: "observe";
  siteId: string;
  deviceId: string;
  sampleIntervalMs: number;
  sources: ObserveSourceConfig[];
  log: {
    directory: string;
    maxSegmentBytes?: number;
    maxTotalBytes?: number;
    fsync?: boolean;
  };
  cursorPath: string;
  uplink?: {
    mqtt: MqttTcpClientConfig;
    maxInFlight?: number;
    ackTimeoutMs?: number;
    pumpIntervalMs?: number;
  };
  http?: { host: string; port: number };
  /**
   * Battery facts and sensor accuracy for outage intelligence. Without it the
   * runtime still records evidence but reports insufficient_evidence.
   */
  battery?: BatteryEvidenceProfile;
  /**
   * Seal every record with a per-device Ed25519 key. The key file must live
   * outside any git work tree (enforced); create it with `npm run keygen:observe`.
   */
  evidence?: { privateKeyPath: string };
}

export type ObserveSourceConfig =
  | ModbusTcpObserveSourceConfig
  | { kind: "replay"; id: string; path: string };

const FORBIDDEN_CONFIG_KEYS = [
  "remoteCommands",
  "commands",
  "commandLedger",
  "authorizer",
  "emsApi",
  "dispatch",
  "setpoints"
];

export function validateObserveConfig(config: unknown): string[] {
  const issues: string[] = [];
  if (typeof config !== "object" || config === null) {
    return ["Observe config must be an object."];
  }
  const value = config as Record<string, unknown>;
  if (value.profile !== "observe") {
    issues.push("profile must be 'observe'.");
  }
  for (const key of FORBIDDEN_CONFIG_KEYS) {
    if (key in value) {
      issues.push(`'${key}' is not allowed: Observe has no command or control path.`);
    }
  }
  for (const key of ["siteId", "deviceId", "cursorPath"]) {
    if (typeof value[key] !== "string" || (value[key] as string).length === 0) {
      issues.push(`${key} must be a non-empty string.`);
    }
  }
  if (value.evidence !== undefined) {
    const evidence = value.evidence as Record<string, unknown>;
    if (typeof evidence !== "object" || evidence === null || typeof evidence.privateKeyPath !== "string") {
      issues.push("evidence.privateKeyPath must be a string.");
    }
  }
  if (typeof value.sampleIntervalMs !== "number" || !(value.sampleIntervalMs > 0)) {
    issues.push("sampleIntervalMs must be > 0.");
  }
  if (!Array.isArray(value.sources) || value.sources.length === 0) {
    issues.push("At least one source is required.");
  } else {
    for (const source of value.sources as Array<Record<string, unknown>>) {
      try {
        assertRtuPassive(source);
      } catch (error) {
        issues.push((error as Error).message);
      }
      if (!["modbus-tcp", "replay", "modbus-rtu-passive", "can-listen-only"].includes(String(source.kind))) {
        issues.push(`Unknown source kind '${String(source.kind)}'.`);
      }
    }
  }
  return issues;
}

export interface SignalState {
  value: number | boolean | null;
  unit: string;
  quality: QualityFlag;
  reasons?: string[];
  source: string;
  sourceId: string;
  sampledAt: string;
}

export interface ObserveAlarm {
  code: string;
  severity: "warning" | "critical";
  message: string;
  since: string;
}

/** Extension point for outage intelligence (Milestone 3). */
export interface ObserveAnalyzer {
  ingest(record: LogRecord): void;
  summary(): Record<string, unknown>;
  /** Results to append to the evidence log as event records. */
  drainEvents?(): Array<{ event: string; at: string; detail: Record<string, unknown> }>;
  /** Called once when every replay source has run out. */
  finalize?(): void;
}

export interface ObserveRuntimeOptions {
  config: ObserveConfig;
  /** Overrides config.sources (tests, demo). */
  sources?: ObserveSource[];
  /** Overrides the MQTT transport built from config.uplink. */
  transport?: UplinkTransport;
  analyzer?: ObserveAnalyzer;
  now?: () => Date;
}

interface SourceHealth {
  lastGoodAt?: string;
  downSince?: string;
  downReason?: string;
  exhausted?: boolean;
}

export class ObserveRuntime {
  public log!: SampleLog;
  public cursor!: AckCursor;
  public uplink?: ObserveUplink;
  public transport?: UplinkTransport;
  public sealer?: Ed25519RecordSealer;
  private readonly config: ObserveConfig;
  private readonly options: ObserveRuntimeOptions;
  private readonly now: () => Date;
  private sources: ObserveSource[] = [];
  private readonly signals = new Map<string, SignalState>();
  private readonly health = new Map<string, SourceHealth>();
  private readonly server = createServer();
  private timer?: NodeJS.Timeout;
  private cycleInFlight = false;
  private httpAddress?: string;
  private started = false;
  private finalized = false;
  private readonly analyzer?: ObserveAnalyzer;

  public constructor(options: ObserveRuntimeOptions) {
    const issues = validateObserveConfig(options.config);
    if (issues.length > 0) {
      throw new Error(`Invalid Observe config: ${issues.join(" ")}`);
    }
    this.options = options;
    this.config = options.config;
    this.now = options.now ?? (() => new Date());
    this.analyzer =
      options.analyzer ?? (options.config.battery ? new OutageAnalyzer({ profile: options.config.battery }) : undefined);
    this.server.on("request", (request, response) => {
      void this.handleRequest(request, response);
    });
  }

  public get address(): string | undefined {
    return this.httpAddress;
  }

  public async start(options: { schedule?: boolean } = {}): Promise<void> {
    this.cursor = await AckCursor.open(this.config.cursorPath);
    if (this.config.evidence) {
      this.sealer = await Ed25519RecordSealer.fromFile(this.config.deviceId, this.config.evidence.privateKeyPath);
    }
    this.log = await SampleLog.open({
      directory: this.config.log.directory,
      maxSegmentBytes: this.config.log.maxSegmentBytes,
      maxTotalBytes: this.config.log.maxTotalBytes,
      fsync: this.config.log.fsync,
      ackedThroughSeq: () => this.cursor.get(),
      now: this.now,
      sealer: this.sealer
    });
    this.sources = this.options.sources ?? (await this.buildSources());
    await this.recoverAfterRestart();

    if (this.config.uplink || this.options.transport) {
      this.transport = this.options.transport ?? this.buildTransport();
      this.uplink = new ObserveUplink({
        siteId: this.config.siteId,
        deviceId: this.config.deviceId,
        log: this.log,
        cursor: this.cursor,
        transport: this.transport,
        maxInFlight: this.config.uplink?.maxInFlight,
        ackTimeoutMs: this.config.uplink?.ackTimeoutMs,
        pumpIntervalMs: this.config.uplink?.pumpIntervalMs
      });
      // The uplink must never block local observation: a broker outage only grows the backlog.
      this.uplink.start().catch((error: unknown) => {
        console.error("[observe] uplink not connected at start; logging locally and retrying", error);
      });
    }

    if (this.config.http) {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        this.server.once("error", rejectPromise);
        this.server.listen(this.config.http!.port, this.config.http!.host, () => {
          this.server.off("error", rejectPromise);
          resolvePromise();
        });
      });
      const address = this.server.address();
      const port = typeof address === "object" && address ? address.port : this.config.http.port;
      this.httpAddress = `http://${this.config.http.host}:${String(port)}`;
    }
    this.started = true;
    if (options.schedule ?? true) {
      this.scheduleNext();
    }
  }

  public async stop(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    while (this.cycleInFlight) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await this.uplink?.stop();
    await this.transport?.close();
    for (const source of this.sources) {
      await source.close?.();
    }
    if (this.httpAddress) {
      await new Promise<void>((resolve) => this.server.close(() => resolve()));
      this.httpAddress = undefined;
    }
    if (this.started) {
      await this.log.close();
    }
    this.started = false;
  }

  /** Reads every source once and logs the result. Returns the records written. */
  public async runCycle(): Promise<LogRecord[]> {
    if (this.cycleInFlight) {
      return [];
    }
    this.cycleInFlight = true;
    const written: LogRecord[] = [];
    try {
      for (const source of this.sources) {
        const health = this.health.get(source.id) ?? {};
        this.health.set(source.id, health);
        if (health.exhausted) {
          continue;
        }
        let snapshot: SourceSnapshot;
        try {
          snapshot = await source.read();
        } catch (error) {
          if (error instanceof ReplayExhaustedError) {
            health.exhausted = true;
            written.push(await this.append({ kind: "event", event: "replay_finished", at: this.now().toISOString(), detail: { sourceId: source.id } }));
            continue;
          }
          if (!health.downSince) {
            health.downSince = health.lastGoodAt ?? this.now().toISOString();
            health.downReason = error instanceof Error ? error.message : String(error);
          }
          continue;
        }
        if (health.downSince) {
          written.push(
            await this.append({
              kind: "gap",
              sourceId: source.id,
              from: health.downSince,
              to: snapshot.sampledAt,
              reason: "source_error",
              detail: health.downReason
            })
          );
          health.downSince = undefined;
          health.downReason = undefined;
        } else if (
          health.lastGoodAt &&
          Date.parse(snapshot.sampledAt) - Date.parse(health.lastGoodAt) > 2 * this.config.sampleIntervalMs
        ) {
          written.push(
            await this.append({
              kind: "gap",
              sourceId: source.id,
              from: health.lastGoodAt,
              to: snapshot.sampledAt,
              reason: "late_sample"
            })
          );
        }
        written.push(await this.append({ kind: "sample", ...snapshot, sourceId: source.id }));
        health.lastGoodAt = snapshot.sampledAt;
        for (const reading of snapshot.readings) {
          this.signals.set(reading.signal, {
            value: reading.value,
            unit: reading.unit,
            quality: reading.quality,
            reasons: reading.reasons,
            source: reading.source,
            sourceId: source.id,
            sampledAt: snapshot.sampledAt
          });
        }
      }
      if (this.replayFinished() && !this.finalized) {
        this.finalized = true;
        this.analyzer?.finalize?.();
      }
      await this.flushAnalyzerEvents(written);
    } finally {
      this.cycleInFlight = false;
    }
    return written;
  }

  /** True when every replay source has run out (demo and tests). */
  public replayFinished(): boolean {
    return this.sources.length > 0 && this.sources.every((source) => this.health.get(source.id)?.exhausted);
  }

  public state(): Record<string, unknown> {
    const simulated = this.sources.some((source) => source.simulated);
    const signals = Object.fromEntries(this.signals);
    const grid = this.signals.get("grid_available");
    const outage =
      !grid || grid.quality === "bad" || typeof grid.value !== "boolean"
        ? "unknown"
        : grid.value
          ? "grid_available"
          : "outage";
    return {
      siteId: this.config.siteId,
      deviceId: this.config.deviceId,
      profile: "observe",
      controlAuthority: "observable",
      simulated,
      generatedAt: this.now().toISOString(),
      outage,
      signals,
      dataQuality: this.dataQuality(),
      alarms: this.alarms(),
      sources: this.sources.map((source) => ({
        id: source.id,
        simulated: source.simulated,
        ...this.health.get(source.id)
      })),
      log: this.started ? this.log.stats() : undefined,
      uplink: this.uplink?.stats(),
      intelligence: this.analyzer?.summary() ?? {
        autonomy: {
          status: "insufficient_evidence",
          reasons: ["no_analyzer_configured"]
        }
      }
    };
  }

  private async append(body: Parameters<SampleLog["append"]>[0]): Promise<LogRecord> {
    const record = await this.log.append(body);
    this.analyzer?.ingest(record);
    return record;
  }

  /** Analyzer conclusions become evidence records, so M4 can sign them. */
  private async flushAnalyzerEvents(written: LogRecord[]): Promise<void> {
    for (const item of this.analyzer?.drainEvents?.() ?? []) {
      written.push(await this.append({ kind: "event", event: `intelligence.${item.event}`, at: item.at, detail: item.detail }));
    }
  }

  /** Sealed records, the report built from them and the public key, for offline checking. */
  public async exportBundle(): Promise<EvidenceBundle> {
    if (!this.sealer) {
      throw new Error("Evidence sealing is not configured (config.evidence).");
    }
    return exportEvidenceBundle({
      log: this.log,
      siteId: this.config.siteId,
      deviceId: this.config.deviceId,
      publicKeyPem: this.sealer.publicKeyPem
    });
  }

  private dataQuality(): { overall: QualityFlag; good: number; suspect: number; bad: number } {
    const counts = { good: 0, suspect: 0, bad: 0 };
    for (const state of this.signals.values()) {
      counts[state.quality] += 1;
    }
    const sourceDown = [...this.health.values()].some((health) => health.downSince);
    const overall: QualityFlag =
      sourceDown || counts.bad > 0 ? "bad" : counts.suspect > 0 ? "suspect" : "good";
    return { overall, ...counts };
  }

  private alarms(): ObserveAlarm[] {
    const alarms: ObserveAlarm[] = [];
    for (const [id, health] of this.health) {
      if (health.downSince) {
        alarms.push({
          code: "source_unreachable",
          severity: "critical",
          message: `Source ${id} unreachable: ${health.downReason ?? "unknown error"}`,
          since: health.downSince
        });
      }
    }
    for (const [signal, state] of this.signals) {
      if (state.quality === "bad") {
        alarms.push({
          code: "bad_measurement",
          severity: "warning",
          message: `${signal} unusable (${(state.reasons ?? []).join(", ")})`,
          since: state.sampledAt
        });
      }
    }
    if (this.signals.get("grid_available")?.value === false) {
      alarms.push({
        code: "grid_outage",
        severity: "warning",
        message: "Grid unavailable: site on battery/generator.",
        since: this.signals.get("grid_available")!.sampledAt
      });
    }
    return alarms;
  }

  private async recoverAfterRestart(): Promise<void> {
    const recent = await this.log.readLatest(200);
    const lastSample = new Map<string, string>();
    for (const record of recent) {
      if (record.kind === "sample") {
        lastSample.set(record.sourceId, record.sampledAt);
      }
    }
    const nowIso = this.now().toISOString();
    await this.append({
      kind: "event",
      event: "observer_started",
      at: nowIso,
      detail: this.log.recovery.truncatedBytes > 0 ? { recovery: this.log.recovery } : undefined
    });
    if (this.config.battery) {
      // The estimator's inputs are part of the evidence, so the verifier can re-run it.
      await this.append({
        kind: "event",
        event: "evidence.battery_profile",
        at: nowIso,
        detail: { profile: this.config.battery }
      });
    }
    for (const source of this.sources) {
      const last = lastSample.get(source.id);
      if (last && !source.simulated && Date.parse(nowIso) - Date.parse(last) > 2 * this.config.sampleIntervalMs) {
        await this.append({ kind: "gap", sourceId: source.id, from: last, to: nowIso, reason: "observer_offline" });
      }
      this.health.set(source.id, last ? { lastGoodAt: source.simulated ? undefined : last } : {});
    }
  }

  private async buildSources(): Promise<ObserveSource[]> {
    const sources: ObserveSource[] = [];
    for (const source of this.config.sources) {
      if (source.kind === "modbus-tcp") {
        sources.push(new ModbusTcpObserveSource(source, this.now));
      } else if (source.kind === "replay") {
        sources.push(await ReplaySource.fromJsonLines(source.id, source.path));
      } else {
        throw new Error(
          `Source kind '${(source as { kind: string }).kind}' has no hardware driver yet (designed only).`
        );
      }
    }
    return sources;
  }

  private buildTransport(): UplinkTransport {
    const client = new MqttTcpClient({
      ...this.config.uplink!.mqtt,
      // Observe publishes evidence; it never needs the broker to queue commands for it.
      cleanSession: this.config.uplink!.mqtt.cleanSession ?? false
    });
    return client;
  }

  private scheduleNext(): void {
    this.timer = setTimeout(async () => {
      try {
        await this.runCycle();
      } catch (error) {
        console.error("[observe] cycle failed", error);
      }
      if (this.started) {
        this.scheduleNext();
      }
    }, this.config.sampleIntervalMs);
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const json = (status: number, body: unknown): void => {
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(body));
    };
    if (request.method !== "GET") {
      response.writeHead(405, { allow: "GET", "content-type": "application/json" });
      response.end(JSON.stringify({ error: "Observe is read-only: only GET is supported." }));
      return;
    }
    try {
      if (url.pathname === "/") {
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
        });
        response.end(renderObservePage());
        return;
      }
      if (url.pathname === "/api/state") {
        json(200, this.state());
        return;
      }
      if (url.pathname === "/report" || url.pathname === "/api/evidence-bundle") {
        if (!this.sealer) {
          json(404, { error: "Evidence sealing is not configured." });
          return;
        }
        const bundle = await this.exportBundle();
        if (url.pathname === "/api/evidence-bundle") {
          json(200, bundle);
          return;
        }
        // Self-check only (key from the device itself); real verification is offline with an independent key.
        const summary = verificationSummary(verifyEvidenceBundle(bundle, { publicKeyPem: this.sealer.publicKeyPem }));
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(renderHealthReportHtml(bundle.report, { ok: summary.ok, lines: ["Device self-check (not an independent verification):", ...summary.lines] }));
        return;
      }
      if (url.pathname === "/api/health") {
        json(200, { ok: true, started: this.started });
        return;
      }
      if (url.pathname === "/api/records") {
        const from = Number(url.searchParams.get("from") ?? "1");
        const requested = Math.floor(Number(url.searchParams.get("limit") ?? "200"));
        const limit = Number.isFinite(requested) && requested >= 1 ? Math.min(1_000, requested) : 200;
        json(200, await this.log.read(Number.isFinite(from) ? from : 1, limit));
        return;
      }
      json(404, { error: "Not found." });
    } catch (error) {
      json(500, { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
