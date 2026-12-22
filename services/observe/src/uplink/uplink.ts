import type { AckCursor } from "../store/durable-file.ts";
import type { SampleLog } from "../store/sample-log.ts";
import {
  OBSERVE_ACK_SCHEMA,
  OBSERVE_RECORD_SCHEMA,
  observeAckTopic,
  observeEventId,
  observeRecordsTopic,
  type ObserveIngestAck,
  type ObserveRecordEnvelope
} from "./protocol.ts";

/** The subset of an MQTT client the uplink needs. No command handling. */
export interface UplinkTransport {
  publish(topic: string, payload: string, options?: { qos?: 0 | 1 }): Promise<void>;
  subscribe(topic: string, handler: (payload: string) => Promise<void>): Promise<void>;
  isConnected(): boolean;
  onConnect(listener: () => void): void;
  close(): Promise<void>;
}

export interface ObserveUplinkOptions {
  siteId: string;
  deviceId: string;
  log: SampleLog;
  cursor: AckCursor;
  transport: UplinkTransport;
  /** Max records published but not yet ingest-acked. Default 100 (backpressure). */
  maxInFlight?: number;
  /** Resend everything above the cursor if no ingest ack arrives for this long. Default 15 s. */
  ackTimeoutMs?: number;
  /** Pump interval. Default 250 ms. */
  pumpIntervalMs?: number;
  now?: () => number;
}

export interface UplinkStats {
  connected: boolean;
  ackedThroughSeq: number;
  sentThroughSeq: number;
  headSeq: number;
  backlog: number;
  inFlight: number;
  published: number;
  resendRounds: number;
  lastAckAt?: string;
}

/**
 * Drains the local log to UtilityCore, oldest first, and advances the durable
 * cursor only on application-level ingest acks.
 */
export class ObserveUplink {
  private readonly options: Required<Omit<ObserveUplinkOptions, "now">> & { now: () => number };
  private sentThrough: number;
  private inFlight: number[] = [];
  private lastProgressAt: number;
  private lastAckAt?: number;
  private published = 0;
  private resendRounds = 0;
  private timer?: NodeJS.Timeout;
  private pumping = false;
  private stopped = false;

  public constructor(options: ObserveUplinkOptions) {
    // Per-field defaults: an explicit `undefined` (e.g. from an absent config
    // section) must not override them.
    this.options = {
      ...options,
      maxInFlight: options.maxInFlight ?? 100,
      ackTimeoutMs: options.ackTimeoutMs ?? 15_000,
      pumpIntervalMs: options.pumpIntervalMs ?? 250,
      now: options.now ?? (() => Date.now())
    };
    this.sentThrough = options.cursor.get();
    this.lastProgressAt = this.options.now();
  }

  public async start(): Promise<void> {
    const { transport, siteId, deviceId } = this.options;
    transport.onConnect(() => {
      // A new connection: anything not ingest-acked may be lost in transit.
      this.rewindToCursor();
    });
    await transport.subscribe(observeAckTopic(siteId, deviceId), (payload) => this.onAck(payload));
    this.timer = setInterval(() => {
      void this.pump();
    }, this.options.pumpIntervalMs);
    this.timer.unref();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    while (this.pumping) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  public stats(): UplinkStats {
    const acked = this.options.cursor.get();
    const head = this.options.log.headSeq();
    return {
      connected: this.options.transport.isConnected(),
      ackedThroughSeq: acked,
      sentThroughSeq: this.sentThrough,
      headSeq: head,
      backlog: Math.max(0, head - acked),
      inFlight: this.inFlight.length,
      published: this.published,
      resendRounds: this.resendRounds,
      lastAckAt: this.lastAckAt === undefined ? undefined : new Date(this.lastAckAt).toISOString()
    };
  }

  /** One pump step; exposed for deterministic tests. */
  public async pump(): Promise<void> {
    if (this.pumping || this.stopped || !this.options.transport.isConnected()) {
      return;
    }
    this.pumping = true;
    try {
      const now = this.options.now();
      if (this.inFlight.length > 0 && now - this.lastProgressAt > this.options.ackTimeoutMs) {
        this.resendRounds += 1;
        this.rewindToCursor();
      }
      const room = this.options.maxInFlight - this.inFlight.length;
      if (room <= 0) {
        return;
      }
      const records = await this.options.log.read(this.sentThrough + 1, room);
      for (const record of records) {
        if (this.stopped || !this.options.transport.isConnected()) {
          break;
        }
        const expected = this.sentThrough + 1;
        const envelope: ObserveRecordEnvelope = {
          schema: OBSERVE_RECORD_SCHEMA,
          eventId: observeEventId(this.options.deviceId, record.seq),
          siteId: this.options.siteId,
          deviceId: this.options.deviceId,
          seq: record.seq,
          ...(record.seq > expected ? { missing: { fromSeq: expected, toSeq: record.seq - 1 } } : {}),
          record
        };
        try {
          await this.options.transport.publish(
            observeRecordsTopic(this.options.siteId, this.options.deviceId),
            JSON.stringify(envelope),
            { qos: 1 }
          );
        } catch {
          break; // stays above the cursor; retried on the next pump
        }
        if (this.inFlight.length === 0) {
          this.lastProgressAt = this.options.now();
        }
        this.sentThrough = record.seq;
        this.inFlight.push(record.seq);
        this.published += 1;
      }
    } finally {
      this.pumping = false;
    }
  }

  private rewindToCursor(): void {
    this.sentThrough = this.options.cursor.get();
    this.inFlight = [];
    this.lastProgressAt = this.options.now();
  }

  private async onAck(payload: string): Promise<void> {
    let ack: ObserveIngestAck;
    try {
      ack = JSON.parse(payload) as ObserveIngestAck;
    } catch {
      return;
    }
    if (
      ack.schema !== OBSERVE_ACK_SCHEMA ||
      ack.deviceId !== this.options.deviceId ||
      !Number.isInteger(ack.ackedThroughSeq)
    ) {
      return;
    }
    // Never accept an ack for records this device has not even written.
    const through = Math.min(ack.ackedThroughSeq, this.options.log.headSeq());
    if (through <= this.options.cursor.get()) {
      return;
    }
    // Not awaited: later acks keep flowing while the cursor write is in
    // flight, and the cursor coalesces them. State moves only once durable.
    this.options.cursor.advance(through).then(
      () => {
        this.inFlight = this.inFlight.filter((seq) => seq > through);
        if (this.sentThrough < through) {
          this.sentThrough = through;
        }
        this.lastProgressAt = this.options.now();
        this.lastAckAt = this.lastProgressAt;
      },
      (error: unknown) => {
        console.error("[observe] ack cursor write failed; records will be resent", error);
      }
    );
  }
}
