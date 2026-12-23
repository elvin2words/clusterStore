import type { LogRecord } from "../types.ts";

/**
 * Observe → UtilityCore record ingest contract (v1).
 *
 * Transport: MQTT QoS 1. Every record is published once per attempt as an
 * envelope with a durable event id `<deviceId>:<seq>`. Delivery is
 * at-least-once, so receivers MUST de-duplicate by eventId.
 *
 * Two different acknowledgements:
 * - Broker PUBACK: the broker accepted the message. It does NOT mean the
 *   record is stored anywhere durable.
 * - Ingest ack (application level): UtilityCore publishes
 *   `{ ackedThroughSeq: N }` on the ack topic only after it has durably stored
 *   every record with seq <= N, or recorded it as declared-missing (see
 *   `missing`). Only this ack advances the device's cursor, and only records
 *   at or below the cursor count as delivered.
 *
 * The ack topic carries no instructions and cannot affect equipment. It is the
 * only topic Observe subscribes to. The broker ACL must allow only the
 * UtilityCore ingest identity to publish to it, because a forged ack could
 * make the device stop retrying records that never arrived (the data would
 * still remain in the local log).
 */
export const OBSERVE_RECORD_SCHEMA = "clusterstore.observe.record/1";
export const OBSERVE_ACK_SCHEMA = "clusterstore.observe.ack/1";

export function observeRecordsTopic(siteId: string, deviceId: string): string {
  return `clusterstore/${siteId}/${deviceId}/observe/records`;
}

export function observeAckTopic(siteId: string, deviceId: string): string {
  return `clusterstore/${siteId}/${deviceId}/observe/ack`;
}

export function observeEventId(deviceId: string, seq: number): string {
  return `${deviceId}:${String(seq)}`;
}

export interface ObserveRecordEnvelope {
  schema: typeof OBSERVE_RECORD_SCHEMA;
  eventId: string;
  siteId: string;
  deviceId: string;
  seq: number;
  /**
   * Sequence numbers the device no longer holds and will never send (evicted
   * under the storage budget). The receiver counts them as accounted for, so
   * its ack can advance past them; the `evicted` record explains why.
   */
  missing?: { fromSeq: number; toSeq: number };
  record: LogRecord;
}

export interface ObserveIngestAck {
  schema: typeof OBSERVE_ACK_SCHEMA;
  deviceId: string;
  ackedThroughSeq: number;
}
