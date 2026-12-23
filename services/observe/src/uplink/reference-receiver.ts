import {
  OBSERVE_ACK_SCHEMA,
  OBSERVE_RECORD_SCHEMA,
  observeAckTopic,
  observeRecordsTopic,
  type ObserveIngestAck,
  type ObserveRecordEnvelope
} from "./protocol.ts";
import type { UplinkTransport } from "./uplink.ts";
import { ANCHOR_SCHEMA, type EvidenceAnchor } from "../proof/evidence.ts";

/**
 * Reference implementation of the UtilityCore side of the ingest contract,
 * used in tests and the demo, and as the specification for the real service:
 * - idempotent by eventId (duplicates are counted, not re-stored),
 * - acks cumulatively, and only after `persist` has resolved,
 * - advances past ranges the device declares missing (evicted).
 */
export interface ReferenceIngestReceiverOptions {
  siteId: string;
  deviceId: string;
  transport: UplinkTransport;
  /** Durable store hook; the ack is published only after it resolves. */
  persist?: (envelope: ObserveRecordEnvelope) => Promise<void>;
  /** Test hook: drop this many outgoing acks (simulates ack loss). */
  dropAcks?: number;
}

export class ReferenceIngestReceiver {
  public readonly stored = new Map<number, ObserveRecordEnvelope>();
  public readonly declaredMissing = new Set<number>();
  public duplicates = 0;
  public acksSent = 0;
  private contiguousThrough = 0;
  private readonly options: ReferenceIngestReceiverOptions;
  private dropAcksRemaining: number;

  public constructor(options: ReferenceIngestReceiverOptions) {
    this.options = options;
    this.dropAcksRemaining = options.dropAcks ?? 0;
  }

  public ackedThrough(): number {
    return this.contiguousThrough;
  }

  /**
   * The newest sealed record this receiver holds without holes: the
   * off-device anchor. A device-side bundle that ends before it, or disagrees
   * with its hash, has been truncated or rewritten.
   */
  public anchor(now: () => Date = () => new Date()): EvidenceAnchor | undefined {
    for (let seq = this.contiguousThrough; seq >= 1; seq -= 1) {
      const hash = this.stored.get(seq)?.record.seal?.hash;
      if (hash) {
        return {
          schema: ANCHOR_SCHEMA,
          deviceId: this.options.deviceId,
          seq,
          hash,
          anchoredAt: now().toISOString(),
          anchoredBy: "reference-ingest-receiver"
        };
      }
    }
    return undefined;
  }

  public async start(): Promise<void> {
    await this.options.transport.subscribe(
      observeRecordsTopic(this.options.siteId, this.options.deviceId),
      (payload) => this.onRecord(payload)
    );
  }

  public async onRecord(payload: string): Promise<void> {
    const envelope = JSON.parse(payload) as ObserveRecordEnvelope;
    if (envelope.schema !== OBSERVE_RECORD_SCHEMA || envelope.deviceId !== this.options.deviceId) {
      return;
    }
    if (this.stored.has(envelope.seq)) {
      this.duplicates += 1;
    } else {
      await this.options.persist?.(envelope);
      this.stored.set(envelope.seq, envelope);
    }
    if (envelope.missing) {
      for (let seq = envelope.missing.fromSeq; seq <= envelope.missing.toSeq; seq += 1) {
        if (!this.stored.has(seq)) {
          this.declaredMissing.add(seq);
        }
      }
    }
    while (
      this.stored.has(this.contiguousThrough + 1) ||
      this.declaredMissing.has(this.contiguousThrough + 1)
    ) {
      this.contiguousThrough += 1;
    }
    if (this.dropAcksRemaining > 0) {
      this.dropAcksRemaining -= 1;
      return;
    }
    const ack: ObserveIngestAck = {
      schema: OBSERVE_ACK_SCHEMA,
      deviceId: this.options.deviceId,
      ackedThroughSeq: this.contiguousThrough
    };
    this.acksSent += 1;
    await this.options.transport.publish(
      observeAckTopic(this.options.siteId, this.options.deviceId),
      JSON.stringify(ack),
      { qos: 1 }
    );
  }
}
