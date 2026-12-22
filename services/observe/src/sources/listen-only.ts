/**
 * Listen-only CAN and Modbus RTU interfaces for Observe.
 *
 * MATURITY: designed + host-tested decoders only. No hardware driver ships,
 * and no device has been verified.
 *
 * Why listen-only matters physically:
 * - CAN: a controller in normal mode transmits ACK bits and error frames,
 *   which is bus activity even if software never sends a frame. A real tap
 *   must put the controller in listen-only (bus-monitoring) mode, e.g.
 *   SocketCAN `ip link set can0 type can bitrate 500000 listen-only on`.
 *   Whether a given adapter supports that is a hardware fact to confirm.
 * - Modbus RTU is single-master. A second master on the same RS-485 segment
 *   corrupts the existing inverter-logger or BMS-inverter link. Observe
 *   therefore never polls an RTU bus that already has a master. It only
 *   sniffs it (and sees only the registers the existing master asks for),
 *   or it uses a dedicated secondary port or gateway that the vendor
 *   documents as safe for a second client.
 */
import type { MeasurementSource } from "@clusterstore/contracts";
import type { SignalReading, SourceSnapshot } from "../types.ts";
import { decodeRegisterValue, type ModbusSignalMapping } from "./modbus-read-only.ts";
import { assessReading, type ObserveSource, type PlausibilityRule } from "./source.ts";

// ---------------------------------------------------------------- CAN -----

export interface CanFrame {
  id: number;
  data: Uint8Array;
  receivedAtMs: number;
}

/** A CAN interface that can only receive. It deliberately has no send method. */
export interface ListenOnlyCanInterface {
  onFrame(handler: (frame: CanFrame) => void): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface CanSignalDecoder {
  signal: string;
  unit: string;
  source: MeasurementSource;
  canId: number;
  /** Decodes the signal from a frame payload; null if not decodable. */
  decode(data: Uint8Array): number | boolean | null;
  plausibility?: PlausibilityRule;
}

export interface ListenOnlyCanSourceConfig {
  id: string;
  /**
   * Where the decoder definitions came from (protocol document and revision,
   * or "UNVALIDATED"). No vendor CAN maps ship with Observe.
   */
  decoderProvenance: string;
  decoders: CanSignalDecoder[];
  /** A value older than this is marked bad (stale). */
  maxAgeMs: number;
}

export class ListenOnlyCanSource implements ObserveSource {
  public readonly id: string;
  public readonly simulated = false;
  private readonly config: ListenOnlyCanSourceConfig;
  private readonly iface: ListenOnlyCanInterface;
  private readonly now: () => number;
  private readonly latest = new Map<number, CanFrame>();

  public constructor(
    config: ListenOnlyCanSourceConfig,
    iface: ListenOnlyCanInterface,
    now: () => number = () => Date.now()
  ) {
    this.id = config.id;
    this.config = config;
    this.iface = iface;
    this.now = now;
    iface.onFrame((frame) => {
      this.latest.set(frame.id, frame);
    });
  }

  public start(): Promise<void> {
    return this.iface.start();
  }

  public async read(): Promise<SourceSnapshot> {
    const nowMs = this.now();
    const readings: SignalReading[] = this.config.decoders.map((decoder) => {
      const frame = this.latest.get(decoder.canId);
      if (!frame) {
        return assessReading(decoder.signal, decoder.unit, decoder.source, null);
      }
      const reading = assessReading(
        decoder.signal,
        decoder.unit,
        decoder.source,
        decoder.decode(frame.data),
        decoder.plausibility
      );
      if (nowMs - frame.receivedAtMs > this.config.maxAgeMs) {
        return { ...reading, quality: "bad", reasons: [...(reading.reasons ?? []), "stale"] };
      }
      return reading;
    });
    return { sourceId: this.id, simulated: false, sampledAt: new Date(nowMs).toISOString(), readings };
  }

  public async close(): Promise<void> {
    await this.iface.stop();
  }
}

// ---------------------------------------------------------- Modbus RTU -----

/** Raw bytes from a passive RS-485 tap. Deliberately no write method. */
export interface PassiveSerialTap {
  onBytes(handler: (chunk: Uint8Array, receivedAtMs: number) => void): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Modbus CRC-16 (poly 0xA001 reflected, init 0xFFFF). Check value "123456789" = 0x4B37. */
export function crc16Modbus(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
  }
  return crc;
}

function crcValid(frame: Uint8Array): boolean {
  if (frame.length < 4) {
    return false;
  }
  const body = frame.subarray(0, frame.length - 2);
  const expected = crc16Modbus(body);
  return frame[frame.length - 2] === (expected & 0xff) && frame[frame.length - 1] === expected >>> 8;
}

export interface ModbusRtuReadTransaction {
  unitId: number;
  functionCode: 3 | 4;
  address: number;
  registers: number[];
  observedAtMs: number;
}

/**
 * Reconstructs read transactions from sniffed RTU traffic. Frames are found
 * by structure and CRC, not by inter-character timing, because USB serial
 * adapters deliver bytes in unpredictable chunks. Writes by the existing
 * master (0x06, 0x10) are recognised and skipped, and noise is skipped one
 * byte at a time until a CRC-valid frame lines up again.
 */
export class ModbusRtuPassiveDecoder {
  private buffer = new Uint8Array(0);
  private pendingRequest?: { unitId: number; functionCode: 3 | 4; address: number; count: number };
  public skippedBytes = 0;

  public push(chunk: Uint8Array, receivedAtMs: number): ModbusRtuReadTransaction[] {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    const transactions: ModbusRtuReadTransaction[] = [];

    while (this.buffer.length >= 4) {
      const length = this.matchFrame();
      if (length === "need_more") {
        break;
      }
      if (length === 0) {
        this.buffer = this.buffer.subarray(1);
        this.skippedBytes += 1;
        continue;
      }
      const frame = this.buffer.subarray(0, length);
      this.buffer = this.buffer.subarray(length);
      const transaction = this.consume(frame, receivedAtMs);
      if (transaction) {
        transactions.push(transaction);
      }
    }
    return transactions;
  }

  /** Length of a CRC-valid frame at the buffer start, 0 if none, or "need_more". */
  private matchFrame(): number | "need_more" {
    const buffer = this.buffer;
    const functionCode = buffer[1]!;
    const candidates: number[] = [];
    if ((functionCode & 0x80) !== 0) {
      candidates.push(5); // exception response
    } else if (functionCode === 0x03 || functionCode === 0x04) {
      candidates.push(8); // request
      candidates.push(5 + buffer[2]!); // response: unit fc count data crc
    } else if (functionCode === 0x06) {
      candidates.push(8); // request and echo response
    } else if (functionCode === 0x10) {
      candidates.push(8); // response
      if (buffer.length >= 7) {
        candidates.push(9 + buffer[6]!); // request
      }
    } else {
      return 0;
    }
    let needMore = false;
    for (const length of candidates) {
      if (buffer.length < length) {
        needMore = true;
        continue;
      }
      if (crcValid(buffer.subarray(0, length))) {
        return length;
      }
    }
    return needMore ? "need_more" : 0;
  }

  private consume(frame: Uint8Array, receivedAtMs: number): ModbusRtuReadTransaction | undefined {
    const unitId = frame[0]!;
    const functionCode = frame[1]!;
    if (functionCode !== 0x03 && functionCode !== 0x04) {
      return undefined; // writes and exceptions from the existing master are not ours to act on
    }
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const isResponse = frame.length === 5 + frame[2]! && frame[2]! % 2 === 0;
    if (!isResponse) {
      // A read request: unit fc addr(2) count(2) crc(2).
      this.pendingRequest = {
        unitId,
        functionCode,
        address: view.getUint16(2),
        count: view.getUint16(4)
      };
      return undefined;
    }
    const byteCount = frame[2]!;
    const request = this.pendingRequest;
    this.pendingRequest = undefined;
    if (
      !request ||
      request.unitId !== unitId ||
      request.functionCode !== functionCode ||
      request.count * 2 !== byteCount
    ) {
      return undefined; // response without a matching request: cannot attribute addresses
    }
    const registers: number[] = [];
    for (let offset = 0; offset < byteCount; offset += 2) {
      registers.push(view.getUint16(3 + offset));
    }
    return { unitId, functionCode, address: request.address, registers, observedAtMs: receivedAtMs };
  }
}

export interface ModbusRtuPassiveSourceConfig {
  kind: "modbus-rtu-passive";
  id: string;
  /** Must be "passive-tap". An active RTU master mode is refused (single-master bus). */
  mode: "passive-tap";
  unitId: number;
  registerMapProvenance: string;
  signals: ModbusSignalMapping[];
  maxAgeMs: number;
}

export function assertRtuPassive(config: { mode?: unknown; kind?: unknown }): void {
  if (config.kind === "modbus-rtu-passive" && config.mode !== "passive-tap") {
    throw new Error(
      "Modbus RTU is single-master: Observe only supports mode 'passive-tap' and will never poll an RTU bus."
    );
  }
}

/** Observes only the registers the existing master already polls. */
export class ModbusRtuPassiveSource implements ObserveSource {
  public readonly id: string;
  public readonly simulated = false;
  private readonly config: ModbusRtuPassiveSourceConfig;
  private readonly decoder = new ModbusRtuPassiveDecoder();
  private readonly registers = new Map<string, { value: number; atMs: number }>();
  private readonly now: () => number;
  private readonly tap: PassiveSerialTap;

  public constructor(config: ModbusRtuPassiveSourceConfig, tap: PassiveSerialTap, now: () => number = () => Date.now()) {
    assertRtuPassive(config);
    this.id = config.id;
    this.config = config;
    this.tap = tap;
    this.now = now;
    tap.onBytes((chunk, atMs) => {
      for (const transaction of this.decoder.push(chunk, atMs)) {
        if (transaction.unitId !== config.unitId) {
          continue;
        }
        transaction.registers.forEach((value, index) => {
          this.registers.set(`${String(transaction.functionCode)}:${String(transaction.address + index)}`, {
            value,
            atMs: transaction.observedAtMs
          });
        });
      }
    });
  }

  public start(): Promise<void> {
    return this.tap.start();
  }

  public async read(): Promise<SourceSnapshot> {
    const nowMs = this.now();
    const readings = this.config.signals.map((mapping) => {
      const count = mapping.type === "u32" || mapping.type === "i32" ? 2 : 1;
      const words: number[] = [];
      let oldest = Number.POSITIVE_INFINITY;
      for (let index = 0; index < count; index += 1) {
        const entry = this.registers.get(`${String(mapping.functionCode)}:${String(mapping.address + index)}`);
        if (!entry) {
          return {
            ...assessReading(mapping.signal, mapping.unit, mapping.source, null),
            reasons: ["not_polled_by_existing_master"]
          };
        }
        words.push(entry.value);
        oldest = Math.min(oldest, entry.atMs);
      }
      const reading = assessReading(
        mapping.signal,
        mapping.unit,
        mapping.source,
        decodeRegisterValue(words, mapping),
        mapping.plausibility
      );
      return nowMs - oldest > this.config.maxAgeMs
        ? { ...reading, quality: "bad" as const, reasons: [...(reading.reasons ?? []), "stale"] }
        : reading;
    });
    return { sourceId: this.id, simulated: false, sampledAt: new Date(nowMs).toISOString(), readings };
  }

  public async close(): Promise<void> {
    await this.tap.stop();
  }
}
