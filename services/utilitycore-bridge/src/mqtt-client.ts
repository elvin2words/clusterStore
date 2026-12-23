import { readFileSync } from "node:fs";
import { connect, type IClientOptions, type MqttClient } from "mqtt";
import type { MqttBrokerPort, MqttPublishOptions } from "./bridge-service.ts";

/**
 * MQTT client for the bridge and Observe uplink, built on mqtt.js (MIT,
 * maintained upstream). It replaces the earlier hand-written MQTT 3.1.1
 * client; the config shape and public API are unchanged.
 *
 * Delivery semantics:
 * - publish() at QoS 1 (the default) resolves only after the broker's PUBACK.
 *   It rejects on timeout or while disconnected, so the caller keeps the
 *   message in its own durable buffer and retries (at-least-once; consumers
 *   de-duplicate by event id). A PUBACK only means the broker accepted the
 *   message. It is NOT proof that UtilityCore stored it: application-level
 *   acknowledgement is the caller's job (see services/observe uplink).
 * - Subscriptions are QoS 1 on a persistent session (cleanSession=false by
 *   default). Incoming messages are PUBACKed on receipt and handled one at a
 *   time; the application-level ack is the authoritative receipt.
 * - Reconnects use jittered exponential backoff. mqtt.js keepalive detects a
 *   half-open link.
 * - Optional last will and mutual TLS (client certificate and key).
 */
export interface MqttTcpClientConfig {
  kind: "mqtt-tcp";
  host: string;
  port: number;
  clientId: string;
  username?: string;
  password?: string;
  /** Read the password from this file at each (re)connect (preferred over `password`). */
  passwordFile?: string;
  keepAliveSeconds?: number;
  /** Default false: keep the broker session so QoS 1 messages queue while offline. */
  cleanSession?: boolean;
  /** QoS used by publish() when the caller does not specify one. Default 1. */
  publishQos?: 0 | 1;
  /** How long to wait for PUBACK/SUBACK before failing. Default 10000 ms. */
  ackTimeoutMs?: number;
  /** How long to wait for CONNACK (and for a reconnect before publishing). Default 15000 ms. */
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

type MessageHandler = (payload: string) => Promise<void>;

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error(`Timed out after ${String(timeoutMs)} ms waiting for ${what}.`));
    }, timeoutMs);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        rejectPromise(error);
      }
    );
  });
}

export class MqttTcpClient implements MqttBrokerPort {
  private readonly config: MqttTcpClientConfig;
  private readonly handlers = new Map<string, MessageHandler>();
  private readonly connectListeners: Array<() => void> = [];
  private client?: MqttClient;
  private closing = false;
  private connectionCount = 0;
  private reconnectAttempt = 0;
  private inboundChain: Promise<void> = Promise.resolve();

  public constructor(config: MqttTcpClientConfig) {
    this.config = config;
  }

  /** True while the broker connection is up (CONNACK received). */
  public isConnected(): boolean {
    return this.client?.connected ?? false;
  }

  /** Number of successful connections (initial connect plus reconnects). */
  public successfulConnectionCount(): number {
    return this.connectionCount;
  }

  /** Called after every successful (re)connect. */
  public onConnect(listener: () => void): void {
    this.connectListeners.push(listener);
  }

  /** Opens the connection (it is otherwise opened lazily on first use). */
  public async connect(): Promise<void> {
    await this.ensureConnected();
  }

  public async publish(
    topic: string,
    payload: string,
    options: MqttPublishOptions = {}
  ): Promise<void> {
    const client = await this.ensureConnected();
    const qos = options.qos ?? this.config.publishQos ?? 1;
    await withTimeout(
      client.publishAsync(topic, payload, { qos, retain: options.retain ?? false }),
      this.config.ackTimeoutMs ?? 10_000,
      `PUBACK for ${topic}`
    );
  }

  public async subscribe(topic: string, handler: MessageHandler): Promise<void> {
    this.handlers.set(topic, handler);
    const client = await this.ensureConnected();
    const granted = await withTimeout(
      client.subscribeAsync(topic, { qos: 1 }),
      this.config.ackTimeoutMs ?? 10_000,
      `SUBACK for ${topic}`
    );
    if (granted.some((grant) => grant.qos === 128)) {
      throw new Error(`Broker rejected subscription to ${topic}.`);
    }
  }

  /** Topics this client has subscribed to (for audits: Observe must never hold a command topic). */
  public subscribedTopics(): string[] {
    return [...this.handlers.keys()];
  }

  public async close(): Promise<void> {
    this.closing = true;
    const client = this.client;
    this.client = undefined;
    if (!client) {
      return;
    }
    // Graceful DISCONNECT so the broker does not publish the will; force it
    // if in-flight messages cannot drain.
    try {
      await withTimeout(client.endAsync(false), 1_000, "graceful MQTT disconnect");
    } catch {
      await client.endAsync(true);
    }
  }

  private readPassword(): string | undefined {
    if (this.config.passwordFile) {
      return readFileSync(this.config.passwordFile, "utf8").trim();
    }
    return this.config.password;
  }

  private initialReconnectPeriod(): number {
    return (this.config.reconnect?.enabled ?? true) ? (this.config.reconnect?.initialDelayMs ?? 1_000) : 0;
  }

  private buildOptions(): IClientOptions {
    const tls = this.config.tls;
    const options: IClientOptions = {
      host: this.config.host,
      port: this.config.port,
      protocol: tls?.enabled ? "mqtts" : "mqtt",
      protocolVersion: 4,
      clientId: this.config.clientId,
      clean: this.config.cleanSession ?? false,
      keepalive: Math.max(5, this.config.keepAliveSeconds ?? 30),
      connectTimeout: this.config.connectTimeoutMs ?? 15_000,
      reconnectPeriod: this.initialReconnectPeriod(),
      resubscribe: true,
      queueQoSZero: false,
      username: this.config.username,
      password: this.readPassword()
    };
    if (this.config.will) {
      options.will = {
        topic: this.config.will.topic,
        payload: Buffer.from(this.config.will.payload, "utf8"),
        qos: this.config.will.qos ?? 1,
        retain: this.config.will.retain ?? false
      };
    }
    if (tls?.enabled) {
      options.servername = tls.servername ?? this.config.host;
      options.rejectUnauthorized = tls.rejectUnauthorized ?? true;
      if (tls.caCertPath) {
        options.ca = readFileSync(tls.caCertPath);
      }
      if (tls.certPath) {
        options.cert = readFileSync(tls.certPath);
      }
      if (tls.keyPath) {
        options.key = readFileSync(tls.keyPath);
      }
      if (tls.keyPassphrase) {
        // Passed through to tls.connect by mqtt.js.
        (options as IClientOptions & { passphrase?: string }).passphrase = tls.keyPassphrase;
      }
    }
    return options;
  }

  private createClient(): MqttClient {
    const client = connect(this.buildOptions());

    // Inbound messages are PUBACKed on receipt and handled strictly in order
    // on our own queue. Deferring the PUBACK until the handler finishes would
    // deadlock: mqtt.js processes inbound packets serially, so a handler that
    // publishes (e.g. a command ack) would wait for a PUBACK that cannot be
    // read. The application-level acknowledgement (command ack / ingest ack)
    // is the authoritative receipt, not the transport PUBACK.
    client.handleMessage = (packet, done) => {
      const handler = this.handlers.get(packet.topic);
      if (handler) {
        const payload = Buffer.isBuffer(packet.payload)
          ? packet.payload.toString("utf8")
          : String(packet.payload);
        this.inboundChain = this.inboundChain.then(() =>
          handler(payload).catch((error: unknown) => {
            console.error(`[MQTT] handler for ${packet.topic} failed`, error);
          })
        );
      }
      done();
    };

    client.on("connect", () => {
      this.connectionCount += 1;
      this.reconnectAttempt = 0;
      client.options.reconnectPeriod = this.initialReconnectPeriod();
      for (const listener of this.connectListeners) {
        listener();
      }
    });
    client.on("close", () => {
      if (this.closing || !(this.config.reconnect?.enabled ?? true)) {
        return;
      }
      const initialDelayMs = this.config.reconnect?.initialDelayMs ?? 1_000;
      const maxDelayMs = this.config.reconnect?.maxDelayMs ?? 60_000;
      const base = Math.min(maxDelayMs, initialDelayMs * 2 ** this.reconnectAttempt);
      this.reconnectAttempt += 1;
      client.options.reconnectPeriod = Math.max(1, Math.round(base * (0.5 + Math.random() * 0.5)));
    });
    client.on("reconnect", () => {
      if (this.config.passwordFile) {
        try {
          client.options.password = this.readPassword();
        } catch (error) {
          console.error("[MQTT] could not re-read password file", error);
        }
      }
    });
    client.on("error", (error) => {
      // mqtt.js keeps reconnecting; surface the reason without crashing.
      console.error("[MQTT] connection error:", error.message);
    });
    return client;
  }

  private async ensureConnected(): Promise<MqttClient> {
    if (this.closing) {
      throw new Error("MQTT client is closed.");
    }
    if (!this.client) {
      this.client = this.createClient();
    }
    const client = this.client;
    if (client.connected) {
      return client;
    }
    await withTimeout(
      new Promise<void>((resolvePromise, rejectPromise) => {
        const onConnect = (): void => {
          cleanup();
          resolvePromise();
        };
        const onError = (error: Error): void => {
          // Authentication and protocol refusals (CONNACK codes) will not fix themselves.
          if (typeof (error as { code?: unknown }).code === "number") {
            cleanup();
            rejectPromise(error);
          }
        };
        const onEnd = (): void => {
          cleanup();
          rejectPromise(new Error("MQTT client is closed."));
        };
        const cleanup = (): void => {
          client.off("connect", onConnect);
          client.off("error", onError);
          client.off("end", onEnd);
        };
        client.on("connect", onConnect);
        client.on("error", onError);
        client.on("end", onEnd);
      }),
      this.config.connectTimeoutMs ?? 15_000,
      `MQTT connection to ${this.config.host}:${String(this.config.port)}`
    );
    return client;
  }
}
