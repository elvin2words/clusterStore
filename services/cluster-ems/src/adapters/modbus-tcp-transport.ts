import { Socket } from "node:net";

export interface ModbusTcpEndpoint {
  host: string;
  port: number;
  unitId: number;
  timeoutMs?: number;
}

/**
 * Modbus TCP request/response transport (MBAP framing, one connection per
 * request, exception decoding). It sends whatever PDU it is given: callers
 * that must be read-only (ClusterStore Observe) wrap it and whitelist
 * function codes before calling request().
 */
export class ModbusTcpTransport {
  private readonly config: ModbusTcpEndpoint;
  private transactionId = 0;

  public constructor(config: ModbusTcpEndpoint) {
    this.config = config;
  }

  public async request(pdu: Buffer): Promise<Buffer> {
    const transactionId = (this.transactionId + 1) % 0xffff;
    this.transactionId = transactionId;

    return new Promise<Buffer>((resolvePromise, rejectPromise) => {
      const socket = new Socket();
      const timeoutMs = this.config.timeoutMs ?? 5_000;
      let settled = false;
      const chunks: Buffer[] = [];

      const finalize = (callback: () => void): void => {
        if (settled) {
          return;
        }

        settled = true;
        socket.destroy();
        callback();
      };

      socket.setTimeout(timeoutMs);
      socket.once("timeout", () => {
        finalize(() => {
          rejectPromise(
            new Error(
              `Timed out waiting for Modbus response from ${this.config.host}:${String(this.config.port)}`
            )
          );
        });
      });
      socket.once("error", (error) => {
        finalize(() => {
          rejectPromise(error);
        });
      });
      socket.on("data", (chunk) => {
        chunks.push(chunk);
        const packet = Buffer.concat(chunks);
        if (packet.byteLength < 7) {
          return;
        }

        const length = packet.readUInt16BE(4);
        const frameLength = 6 + length;
        if (packet.byteLength < frameLength) {
          return;
        }

        const responseTransactionId = packet.readUInt16BE(0);
        if (responseTransactionId !== transactionId) {
          return;
        }

        const functionCode = packet.readUInt8(7);
        if ((functionCode & 0x80) !== 0) {
          const exceptionCode = packet.readUInt8(8);
          finalize(() => {
            rejectPromise(
              new Error(
                `Modbus exception: ${modbusExceptionName(exceptionCode)} (0x${exceptionCode.toString(16).padStart(2, "0")}) for function 0x${(functionCode & 0x7f).toString(16).padStart(2, "0")}`
              )
            );
          });
          return;
        }

        const payload = packet.subarray(7, frameLength);
        finalize(() => {
          resolvePromise(payload);
        });
      });
      socket.connect(this.config.port, this.config.host, () => {
        const frame = Buffer.alloc(7 + pdu.byteLength);
        frame.writeUInt16BE(transactionId, 0);
        frame.writeUInt16BE(0, 2);
        frame.writeUInt16BE(pdu.byteLength + 1, 4);
        frame.writeUInt8(this.config.unitId, 6);
        pdu.copy(frame, 7);
        socket.write(frame);
      });
    });
  }
}

export function modbusExceptionName(code: number): string {
  const names: Record<number, string> = {
    0x01: "Illegal Function",
    0x02: "Illegal Data Address",
    0x03: "Illegal Data Value",
    0x04: "Server Device Failure",
    0x05: "Acknowledge",
    0x06: "Server Device Busy",
    0x08: "Memory Parity Error",
    0x0a: "Gateway Path Unavailable",
    0x0b: "Gateway Target Device Failed to Respond"
  };
  return names[code] ?? "Unknown Exception";
}

