import type { MeasurementSource } from "@clusterstore/contracts";
import {
  ModbusTcpTransport,
  type ModbusTcpEndpoint
} from "../../../cluster-ems/src/adapters/modbus-tcp-transport.ts";
import type { SourceSnapshot } from "../types.ts";
import { assessReading, type ObserveSource, type PlausibilityRule } from "./source.ts";

/** The only Modbus function codes Observe may ever put on the wire. */
export const READ_ONLY_FUNCTION_CODES: readonly number[] = Object.freeze([0x03, 0x04]);

/**
 * Modbus TCP client that can only read. It reuses the EMS transport (MBAP
 * framing, timeouts, exception decoding) and refuses to build or send any PDU
 * whose function code is not 0x03 (read holding registers) or 0x04 (read
 * input registers). There is no write method to call.
 */
export class ReadOnlyModbusTcpClient {
  private readonly transport: ModbusTcpTransport;

  public constructor(endpoint: ModbusTcpEndpoint) {
    this.transport = new ModbusTcpTransport(endpoint);
  }

  public readHoldingRegisters(address: number, count: number): Promise<number[]> {
    return this.readRegisters(0x03, address, count);
  }

  public readInputRegisters(address: number, count: number): Promise<number[]> {
    return this.readRegisters(0x04, address, count);
  }

  private async readRegisters(functionCode: number, address: number, count: number): Promise<number[]> {
    if (!READ_ONLY_FUNCTION_CODES.includes(functionCode)) {
      throw new Error(`Function code 0x${functionCode.toString(16)} is not a read; Observe never writes.`);
    }
    if (!Number.isInteger(count) || count < 1 || count > 125) {
      throw new Error("Register count must be 1..125.");
    }
    const pdu = Buffer.alloc(5);
    pdu.writeUInt8(functionCode, 0);
    pdu.writeUInt16BE(address, 1);
    pdu.writeUInt16BE(count, 3);
    // Belt and braces: re-check the byte actually being sent.
    if (!READ_ONLY_FUNCTION_CODES.includes(pdu.readUInt8(0))) {
      throw new Error("Refusing to send a non-read Modbus PDU.");
    }
    const response = await this.transport.request(pdu);
    if (response.readUInt8(0) !== functionCode) {
      throw new Error(`Unexpected Modbus function code in response: ${String(response.readUInt8(0))}`);
    }
    const byteCount = response.readUInt8(1);
    if (byteCount !== count * 2) {
      throw new Error(`Modbus response byte count ${String(byteCount)} != ${String(count * 2)}.`);
    }
    const words: number[] = [];
    for (let offset = 0; offset < byteCount; offset += 2) {
      words.push(response.readUInt16BE(2 + offset));
    }
    return words;
  }
}

export interface ModbusSignalMapping {
  signal: string;
  unit: string;
  source: MeasurementSource;
  functionCode: 3 | 4;
  address: number;
  type: "u16" | "i16" | "u32" | "i32" | "bool";
  wordOrder?: "msw-first" | "lsw-first";
  /** value = raw * scale + offset */
  scale?: number;
  offset?: number;
  /** For bool: value is true when (raw & mask) !== 0. Default mask 1. */
  mask?: number;
  plausibility?: PlausibilityRule;
}

export interface ModbusTcpObserveSourceConfig extends ModbusTcpEndpoint {
  kind: "modbus-tcp";
  id: string;
  /**
   * Where the register map came from (datasheet title and revision, or
   * "UNVALIDATED"). Observe never ships vendor maps it has not checked
   * against a datasheet or a device.
   */
  registerMapProvenance: string;
  signals: ModbusSignalMapping[];
}

export function decodeRegisterValue(words: number[], mapping: ModbusSignalMapping): number | boolean {
  const raw = (() => {
    switch (mapping.type) {
      case "bool":
      case "u16":
        return words[0] ?? 0;
      case "i16": {
        const value = words[0] ?? 0;
        return value > 0x7fff ? value - 0x10000 : value;
      }
      case "u32":
      case "i32": {
        const ordered = mapping.wordOrder === "lsw-first" ? [...words].reverse() : words;
        const combined = (((ordered[0] ?? 0) << 16) | (ordered[1] ?? 0)) >>> 0;
        return mapping.type === "u32" ? combined : combined > 0x7fffffff ? combined - 0x1_0000_0000 : combined;
      }
    }
  })();
  if (mapping.type === "bool") {
    return (raw & (mapping.mask ?? 1)) !== 0;
  }
  return raw * (mapping.scale ?? 1) + (mapping.offset ?? 0);
}

export class ModbusTcpObserveSource implements ObserveSource {
  public readonly id: string;
  public readonly simulated = false;
  private readonly config: ModbusTcpObserveSourceConfig;
  private readonly client: ReadOnlyModbusTcpClient;
  private readonly now: () => Date;

  public constructor(config: ModbusTcpObserveSourceConfig, now: () => Date = () => new Date()) {
    this.id = config.id;
    this.config = config;
    this.client = new ReadOnlyModbusTcpClient(config);
    this.now = now;
  }

  public async read(): Promise<SourceSnapshot> {
    const sampledAt = this.now().toISOString();
    const readings = [];
    for (const mapping of this.config.signals) {
      const count = mapping.type === "u32" || mapping.type === "i32" ? 2 : 1;
      const words =
        mapping.functionCode === 3
          ? await this.client.readHoldingRegisters(mapping.address, count)
          : await this.client.readInputRegisters(mapping.address, count);
      readings.push(
        assessReading(
          mapping.signal,
          mapping.unit,
          mapping.source,
          decodeRegisterValue(words, mapping),
          mapping.plausibility
        )
      );
    }
    return { sourceId: this.id, simulated: false, sampledAt, readings };
  }
}
