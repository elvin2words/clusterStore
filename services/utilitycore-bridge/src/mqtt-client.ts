import { Socket } from "node:net";
import { connect as connectTls, type ConnectionOptions, type TLSSocket } from "node:tls";
import { readFile } from "node:fs/promises";
import type { MqttBrokerPort, MqttPublishOptions } from "./bridge-service.ts";

/**
 * Minimal, dependency-free MQTT 3.1.1 client for the bridge.
 *
 * Delivery guarantees:
 * - publish() at QoS 1 (default) resolves only after the broker's PUBACK, and
 *   rejects on timeout or connection loss, so callers can keep the message in
 *   their own durable buffer and retry. This gives at-least-once delivery;
 *   consumers de-duplicate by message id.
 * - Subscriptions are requested at QoS 1 with a persistent session
 *   (cleanSession=false by default), so the broker queues commands while the
 *   link is down. Incoming QoS 1 messages are handled strictly in order and
 *   PUBACKed after the handler finishes.
 * - The connection is re-established automatically with exponential backoff,
 *   and a silent (half-open) link is detected from missing PINGRESP traffic.
 * - Optional last will (e.g. retained "offline" status) and mutual TLS.
 */
export interface MqttTcpClientConfig {
  kind: "mqtt-tcp";
  host: string;
  port: number;
  clientId: string;
  username?: string;
  password?: string;
  /** Read the password from this file at connect time (preferred over `password`). */
  passwordFile?: string;
  keepAliveSeconds?: number;
  /** Default false: keep the broker session so QoS 1 commands queue while offline. */
  cleanSession?: boolean;
  /** QoS used by publish() when the caller does not specify one. Default 1. */
  publishQos?: 0 | 1;
  /** How long to wait for PUBACK/SUBACK before failing. Default 10000 ms. */
  ackTimeoutMs?: number;
  /** How long to wait for CONNACK. Default 15000 ms. */
  connectTimeoutMs?: number;
  reconnect?: {
    enabled?: boolean;
    initialDelayMs?: number;
    maxDelayMs?: number;
  };
  will?: {
    topic: string;
    payload: string;
    qos?: 0 | 1;
    retain?: boolean;
  };
  tls?: {
    enabled: boolean;
    servername?: string;
    rejectUnauthorized?: boolean;
    caCertPath?: string;
    /** Client certificate for mutual TLS. */
    certPath?: string;
    /** Client private key for mutual TLS. */
    keyPath?: string;
    keyPassphrase?: string;
  };
}

interface PendingAck {
  resolve(): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
}

const PACKET_CONNECT = 1;
const PACKET_CONNACK = 2;
const PACKET_PUBLISH = 3;
const PACKET_PUBACK = 4;
const PACKET_SUBACK = 9;
const PACKET_PINGRESP = 13;

function encodeUtf8String(value: string): Buffer {
  const payload = Buffer.from(value, "utf8");
  const prefix = Buffer.alloc(2);
  prefix.writeUInt16BE(payload.byteLength, 0);
  return Buffer.concat([prefix, payload]);
}

function encodeRemainingLength(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let encoded = remaining % 128;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) {
      encoded |= 0x80;
    }
    bytes.push(encoded);
  } while (remaining > 0);
  return Buffer.from(bytes);
}

function tryParsePacket(buffer: Buffer): { packet?: Buffer; consumed: number } {
  if (buffer.byteLength < 2) {
    return { consumed: 0 };
  }

  let multiplier = 1;
  let remainingLength = 0;
  let index = 1;
  while (index < buffer.byteLength && index <= 4) {
    const encoded = buffer[index] ?? 0;
    remainingLength += (encoded & 0x7f) * multiplier;
    multiplier *= 128;
    index += 1;
    if ((encoded & 0x80) === 0) {
      const packetLength = index + remainingLength;
      if (buffer.byteLength < packetLength) {
        return { consumed: 0 };
      }
      return {
        packet: buffer.subarray(0, packetLength),
        consumed: packetLength
      };
    }
  }

  return { consumed: 0 };
}

function packetBody(packet: Buffer): Buffer {
  let index = 1;
  while (index < packet.byteLength) {
    const encoded = packet[index] ?? 0;
    index += 1;
    if ((encoded & 0x80) === 0) {
      return packet.subarray(index);
    }
  }
  return Buffer.alloc(0);
}

export class MqttTcpClient implements MqttBrokerPort {
  private readonly config: MqttTcpClientConfig;
  private socket?: Socket | TLSSocket;
  private connectPromise?: Promise<void>;
  private connectResolver?: PendingAck;
  private incomingBuffer = Buffer.alloc(0);
  private readonly subscriptions = new Map<string, (payload: string) => Promise<void>>();
  private readonly pendingSubAcks = new Map<number, PendingAck>();
  private readonly pendingPubAcks = new Map<number, PendingAck>();
  private packetIdentifier = 0;
  private pingTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectAttempt = 0;
  private lastPacketReceivedAt = 0;
  private connected = false;
  private closing = false;
  private inboundChain: Promise<void> = Promise.resolve();
  private connectionCount = 0;

  public constructor(config: MqttTcpClientConfig) {
    this.config = config;
  }

  /** True when a CONNACK has been received on the current socket. */
  public isConnected(): boolean {
    return this.connected;
  }

  /** Number of successful connections (initial connect + reconnects). */
  public successfulConnectionCount(): number {
    return this.connectionCount;
  }

  public async publish(
    topic: string,
    payload: string,
    options: MqttPublishOptions = {}
  ): Promise<void> {
    await this.ensureConnected();
    const qos = options.qos ?? this.config.publishQos ?? 1;
    const retain = options.retain ?? false;
    const topicBytes = encodeUtf8String(topic);
    const payloadBytes = Buffer.from(payload, "utf8");
    const header = 0x30 | (qos << 1) | (retain ? 1 : 0);

    if (qos === 0) {
      const packet = Buffer.concat([
        Buffer.from([header]),
        encodeRemainingLength(topicBytes.byteLength + payloadBytes.byteLength),
        topicBytes,
        payloadBytes
      ]);
      await this.writePacket(packet);
      return;
    }

    const packetId = this.nextPacketIdentifier();
    const packetIdBytes = Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff]);
    const packet = Buffer.concat([
      Buffer.from([header]),
      encodeRemainingLength(topicBytes.byteLength + 2 + payloadBytes.byteLength),
      topicBytes,
      packetIdBytes,
      payloadBytes
    ]);
    const acknowledged = this.awaitAck(this.pendingPubAcks, packetId, `PUBACK for ${topic}`);
    try {
      await this.writePacket(packet);
    } catch (error) {
      this.failPending(this.pendingPubAcks, packetId, error);
    }
    await acknowledged;
  }

  public async subscribe(
    topic: string,
    handler: (payload: string) => Promise<void>
  ): Promise<void> {
    const alreadyConnected = this.connected;
    this.subscriptions.set(topic, handler);
    await this.ensureConnected();
    // A fresh connection subscribes to every registered topic during connect.
    if (alreadyConnected) {
      await this.sendSubscribe(topic);
    }
  }

  public async close(): Promise<void> {
    this.closing = true;
    this.connected = false;
    this.clearTimers();
    this.rejectAllPending(new Error("MQTT client closed."));

    const socket = this.socket;
    this.socket = undefined;
    if (!socket) {
      return;
    }

    await new Promise<void>((resolvePromise) => {
      socket.once("close", () => {
        resolvePromise();
      });
      try {
        // DISCONNECT: a graceful close, so the broker does not publish the will.
        socket.write(Buffer.from([0xe0, 0x00]));
      } catch {
        // ignore
      }
      socket.end();
      setTimeout(() => socket.destroy(), 200).unref();
    });
  }

  private async ensureConnected(): Promise<void> {
    if (this.connected) {
      return;
    }
    if (this.closing) {
      throw new Error("MQTT client is closed.");
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.openConnection();
    try {
      await this.connectPromise;
      this.reconnectAttempt = 0;
    } finally {
      this.connectPromise = undefined;
    }
  }

  private async openConnection(): Promise<void> {
    const socket = await this.createSocket();
    if (this.closing) {
      socket.destroy();
      throw new Error("MQTT client is closed.");
    }
    this.socket = socket;
    this.connected = false;
    this.incomingBuffer = Buffer.alloc(0);

    socket.setKeepAlive(true);
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => {
      this.onData(chunk);
    });
    socket.on("close", () => {
      this.onSocketClosed(socket);
    });
    socket.on("error", (error) => {
      if (this.connectResolver) {
        this.connectResolver.reject(error instanceof Error ? error : new Error(String(error)));
        this.connectResolver = undefined;
      }
    });

    const password = await this.resolvePassword();
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const timeoutMs = this.config.connectTimeoutMs ?? 15_000;
      const timer = setTimeout(() => {
        if (this.connectResolver) {
          this.connectResolver = undefined;
          rejectPromise(new Error(`MQTT CONNACK not received within ${String(timeoutMs)} ms.`));
          socket.destroy();
        }
      }, timeoutMs);
      timer.unref();
      this.connectResolver = {
        resolve: () => {
          clearTimeout(timer);
          resolvePromise();
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        }
      };
      socket.write(this.buildConnectPacket(password));
    });

    this.connectionCount += 1;
    this.lastPacketReceivedAt = Date.now();

    try {
      for (const topic of this.subscriptions.keys()) {
        await this.sendSubscribe(topic);
      }
    } catch (error) {
      // Never stay connected with missing subscriptions: drop the link so the
      // reconnect loop retries the whole handshake.
      socket.destroy();
      throw error;
    }

    this.startKeepAlive();
  }

  private buildConnectPacket(password: string | undefined): Buffer {
    const keepAlive = this.config.keepAliveSeconds ?? 30;
    const cleanSession = this.config.cleanSession ?? false;
    let flags = cleanSession ? 0b0000_0010 : 0;
    const payloadParts = [encodeUtf8String(this.config.clientId)];

    if (this.config.will) {
      const willQos = this.config.will.qos ?? 1;
      flags |= 0b0000_0100;
      flags |= (willQos & 0x03) << 3;
      if (this.config.will.retain ?? true) {
        flags |= 0b0010_0000;
      }
      payloadParts.push(encodeUtf8String(this.config.will.topic));
      payloadParts.push(encodeUtf8String(this.config.will.payload));
    }
    if (this.config.username) {
      flags |= 0b1000_0000;
      payloadParts.push(encodeUtf8String(this.config.username));
    }
    if (password) {
      flags |= 0b0100_0000;
      payloadParts.push(encodeUtf8String(password));
    }

    const variableHeader = Buffer.concat([
      encodeUtf8String("MQTT"),
      Buffer.from([0x04, flags]),
      Buffer.from([(keepAlive >> 8) & 0xff, keepAlive & 0xff])
    ]);
    const payload = Buffer.concat(payloadParts);
    return Buffer.concat([
      Buffer.from([PACKET_CONNECT << 4]),
      encodeRemainingLength(variableHeader.byteLength + payload.byteLength),
      variableHeader,
      payload
    ]);
  }

  private async resolvePassword(): Promise<string | undefined> {
    if (this.config.passwordFile) {
      return (await readFile(this.config.passwordFile, "utf8")).trim();
    }
    return this.config.password;
  }

  private startKeepAlive(): void {
    const keepAliveSeconds = Math.max(5, this.config.keepAliveSeconds ?? 30);
    const intervalMs = keepAliveSeconds * 500;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
    }
    this.pingTimer = setInterval(() => {
      if (!this.connected || !this.socket) {
        return;
      }
      // Half-open detection: no traffic (not even PINGRESP) for 1.5x keepalive.
      if (Date.now() - this.lastPacketReceivedAt > keepAliveSeconds * 1500) {
        this.socket.destroy(new Error("MQTT keepalive timeout."));
        return;
      }
      this.socket.write(Buffer.from([0xc0, 0x00]));
    }, intervalMs);
    this.pingTimer.unref();
  }

  private onSocketClosed(socket: Socket | TLSSocket): void {
    if (this.socket !== socket) {
      return;
    }
    this.socket = undefined;
    this.connected = false;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
    if (this.connectResolver) {
      this.connectResolver.reject(new Error("MQTT connection closed before CONNACK."));
      this.connectResolver = undefined;
    }
    this.rejectAllPending(new Error("MQTT connection lost."));

    if (!this.closing && (this.config.reconnect?.enabled ?? true) && this.subscriptions.size > 0) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closing) {
      return;
    }
    const initialDelayMs = this.config.reconnect?.initialDelayMs ?? 1_000;
    const maxDelayMs = this.config.reconnect?.maxDelayMs ?? 60_000;
    const baseDelay = Math.min(maxDelayMs, initialDelayMs * 2 ** this.reconnectAttempt);
    const delayMs = Math.round(baseDelay * (0.5 + Math.random() * 0.5));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.ensureConnected().catch(() => {
        this.scheduleReconnect();
      });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private async createSocket(): Promise<Socket | TLSSocket> {
    if (!this.config.tls?.enabled) {
      return new Promise<Socket>((resolvePromise, rejectPromise) => {
        const socket = new Socket();
        socket.once("error", rejectPromise);
        socket.connect(this.config.port, this.config.host, () => {
          socket.off("error", rejectPromise);
          resolvePromise(socket);
        });
      });
    }

    const tlsOptions: ConnectionOptions = {
      host: this.config.host,
      port: this.config.port,
      servername: this.config.tls.servername ?? this.config.host,
      rejectUnauthorized: this.config.tls.rejectUnauthorized ?? true
    };
    if (this.config.tls.caCertPath) {
      tlsOptions.ca = await readFile(this.config.tls.caCertPath);
    }
    if (this.config.tls.certPath) {
      tlsOptions.cert = await readFile(this.config.tls.certPath);
    }
    if (this.config.tls.keyPath) {
      tlsOptions.key = await readFile(this.config.tls.keyPath);
    }
    if (this.config.tls.keyPassphrase) {
      tlsOptions.passphrase = this.config.tls.keyPassphrase;
    }

    return new Promise<TLSSocket>((resolvePromise, rejectPromise) => {
      const socket = connectTls(tlsOptions, () => {
        socket.off("error", rejectPromise);
        resolvePromise(socket);
      });
      socket.once("error", rejectPromise);
    });
  }

  private async sendSubscribe(topic: string): Promise<void> {
    const packetId = this.nextPacketIdentifier();
    const topicBytes = encodeUtf8String(topic);
    const payload = Buffer.concat([topicBytes, Buffer.from([0x01])]); // request QoS 1
    const variableHeader = Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff]);
    const packet = Buffer.concat([
      Buffer.from([0x82]),
      encodeRemainingLength(variableHeader.byteLength + payload.byteLength),
      variableHeader,
      payload
    ]);

    const acknowledged = this.awaitAck(this.pendingSubAcks, packetId, `SUBACK for ${topic}`);
    try {
      await this.writePacket(packet);
    } catch (error) {
      this.failPending(this.pendingSubAcks, packetId, error);
    }
    await acknowledged;
  }

  private awaitAck(pending: Map<number, PendingAck>, packetId: number, label: string): Promise<void> {
    return new Promise<void>((resolvePromise, rejectPromise) => {
      const timeoutMs = this.config.ackTimeoutMs ?? 10_000;
      const timer = setTimeout(() => {
        if (pending.delete(packetId)) {
          rejectPromise(new Error(`MQTT ${label} not received within ${String(timeoutMs)} ms.`));
        }
      }, timeoutMs);
      timer.unref();
      pending.set(packetId, { resolve: resolvePromise, reject: rejectPromise, timer });
    });
  }

  private failPending(pending: Map<number, PendingAck>, packetId: number, error: unknown): void {
    const entry = pending.get(packetId);
    if (!entry) {
      return;
    }
    pending.delete(packetId);
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    entry.reject(error instanceof Error ? error : new Error(String(error)));
  }

  private rejectAllPending(error: Error): void {
    for (const pending of [this.pendingPubAcks, this.pendingSubAcks]) {
      for (const [packetId] of [...pending.entries()]) {
        this.failPending(pending, packetId, error);
      }
    }
  }

  private writePacket(packet: Buffer): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      return Promise.reject(new Error("MQTT socket is not connected."));
    }
    return new Promise<void>((resolvePromise, rejectPromise) => {
      socket.write(packet, (error) => {
        if (error) {
          rejectPromise(error);
          return;
        }
        resolvePromise();
      });
    });
  }

  private onData(chunk: Buffer): void {
    this.lastPacketReceivedAt = Date.now();
    this.incomingBuffer = Buffer.concat([this.incomingBuffer, chunk]);
    while (true) {
      const parsed = tryParsePacket(this.incomingBuffer);
      if (!parsed.packet) {
        break;
      }
      this.incomingBuffer = this.incomingBuffer.subarray(parsed.consumed);
      this.handlePacket(parsed.packet);
    }
  }

  private handlePacket(packet: Buffer): void {
    const packetType = packet.readUInt8(0) >> 4;
    const body = packetBody(packet);

    if (packetType === PACKET_CONNACK) {
      const returnCode = body.readUInt8(1);
      if (returnCode !== 0) {
        this.connectResolver?.reject(new Error(`MQTT CONNACK returned ${String(returnCode)}`));
        this.connectResolver = undefined;
        return;
      }
      this.connected = true;
      this.connectResolver?.resolve();
      this.connectResolver = undefined;
      return;
    }

    if (packetType === PACKET_SUBACK) {
      const packetId = body.readUInt16BE(0);
      const entry = this.pendingSubAcks.get(packetId);
      if (entry) {
        this.pendingSubAcks.delete(packetId);
        if (entry.timer) {
          clearTimeout(entry.timer);
        }
        const granted = body.readUInt8(2);
        if (granted === 0x80) {
          entry.reject(new Error("MQTT broker refused the subscription."));
        } else {
          entry.resolve();
        }
      }
      return;
    }

    if (packetType === PACKET_PUBACK) {
      const packetId = body.readUInt16BE(0);
      const entry = this.pendingPubAcks.get(packetId);
      if (entry) {
        this.pendingPubAcks.delete(packetId);
        if (entry.timer) {
          clearTimeout(entry.timer);
        }
        entry.resolve();
      }
      return;
    }

    if (packetType === PACKET_PINGRESP || packetType !== PACKET_PUBLISH) {
      return;
    }

    const topicLength = body.readUInt16BE(0);
    const topic = body.subarray(2, 2 + topicLength).toString("utf8");
    const qos = ((packet.readUInt8(0) & 0x0f) & 0b0110) >> 1;
    let cursor = 2 + topicLength;
    let packetId: number | undefined;
    if (qos > 0) {
      packetId = body.readUInt16BE(cursor);
      cursor += 2;
    }
    const message = body.subarray(cursor).toString("utf8");
    const socket = this.socket;

    // Process inbound messages strictly in arrival order.
    this.inboundChain = this.inboundChain.then(async () => {
      const handler = this.subscriptions.get(topic);
      try {
        if (handler) {
          await handler(message);
        }
      } catch (error) {
        console.error(`[MQTT] handler for ${topic} failed`, error);
      }
      if (qos === 1 && packetId !== undefined && socket && !socket.destroyed) {
        socket.write(Buffer.from([0x40, 0x02, (packetId >> 8) & 0xff, packetId & 0xff]));
      }
    });
  }

  private nextPacketIdentifier(): number {
    this.packetIdentifier = (this.packetIdentifier % 0xffff) + 1;
    return this.packetIdentifier;
  }
}
