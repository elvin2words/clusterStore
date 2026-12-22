import net from "node:net";

// Small MQTT 3.1.1 broker for tests and local smoke runs. Supports QoS 0/1
// publish (with PUBACK), QoS 1 subscriptions, retained messages, last will,
// username/password checks and fault injection (withheld PUBACKs, forced
// disconnects, refused connections).

function encodeRemainingLength(value) {
  const bytes = [];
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

function encodeUtf8String(value) {
  const payload = Buffer.from(value, "utf8");
  const prefix = Buffer.alloc(2);
  prefix.writeUInt16BE(payload.length, 0);
  return Buffer.concat([prefix, payload]);
}

function tryParsePacket(buffer) {
  if (buffer.length < 2) {
    return { consumed: 0 };
  }

  let multiplier = 1;
  let remainingLength = 0;
  let index = 1;
  while (index < buffer.length) {
    const encoded = buffer[index];
    remainingLength += (encoded & 0x7f) * multiplier;
    multiplier *= 128;
    index += 1;
    if ((encoded & 0x80) === 0) {
      const total = index + remainingLength;
      if (buffer.length < total) {
        return { consumed: 0 };
      }
      return {
        packet: buffer.subarray(0, total),
        consumed: total
      };
    }
  }

  return { consumed: 0 };
}

function packetPayload(packet) {
  let index = 1;
  while (index < packet.length) {
    const encoded = packet[index];
    index += 1;
    if ((encoded & 0x80) === 0) {
      return packet.subarray(index);
    }
  }
  return Buffer.alloc(0);
}

function readUtf8(buffer, offset) {
  const length = buffer.readUInt16BE(offset);
  return {
    value: buffer.subarray(offset + 2, offset + 2 + length).toString("utf8"),
    next: offset + 2 + length
  };
}

function parseConnect(payload) {
  let cursor = readUtf8(payload, 0).next; // protocol name
  const protocolLevel = payload.readUInt8(cursor);
  const flags = payload.readUInt8(cursor + 1);
  const keepAliveSeconds = payload.readUInt16BE(cursor + 2);
  cursor += 4;
  const clientId = readUtf8(payload, cursor);
  cursor = clientId.next;
  const info = {
    protocolLevel,
    clientId: clientId.value,
    cleanSession: (flags & 0b10) !== 0,
    keepAliveSeconds
  };
  if (flags & 0b100) {
    const willTopic = readUtf8(payload, cursor);
    const willPayload = readUtf8(payload, willTopic.next);
    cursor = willPayload.next;
    info.will = {
      topic: willTopic.value,
      payload: willPayload.value,
      qos: (flags >> 3) & 0x03,
      retain: (flags & 0b10_0000) !== 0
    };
  }
  if (flags & 0b1000_0000) {
    const username = readUtf8(payload, cursor);
    cursor = username.next;
    info.username = username.value;
  }
  if (flags & 0b0100_0000) {
    info.password = readUtf8(payload, cursor).value;
  }
  return info;
}

export class FakeMqttBroker {
  constructor(options = {}) {
    this.messages = [];
    this.retained = new Map();
    this.connections = [];
    this.pubAcksSent = 0;
    /** When true, QoS 1 publishes are recorded but never PUBACKed. */
    this.withholdPubAcks = false;
    /** When set, CONNECT with other credentials gets CONNACK code 4. */
    this.credentials = options.credentials;
    this.clients = new Set();
    this.server = net.createServer((socket) => {
      const client = {
        socket,
        subscriptions: new Set(),
        graceful: false,
        connectInfo: undefined
      };
      this.clients.add(client);
      let pending = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        while (true) {
          const parsed = tryParsePacket(pending);
          if (!parsed.packet) {
            break;
          }
          pending = pending.subarray(parsed.consumed);
          this.handlePacket(client, parsed.packet);
        }
      });
      socket.on("error", () => {});
      socket.on("close", () => {
        this.clients.delete(client);
        const will = client.connectInfo?.will;
        if (will && !client.graceful) {
          this.route(will.topic, will.payload, will.retain);
        }
      });
    });
  }

  async start(options = {}) {
    const host = options.host ?? "127.0.0.1";
    const port = options.port ?? 0;
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });

    const address = this.server.address();
    this.host = address.address;
    this.port = address.port;
    return {
      host: this.host,
      port: this.port
    };
  }

  async stop() {
    for (const client of this.clients) {
      client.socket.destroy();
    }
    await new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }

  /** Simulate a network drop: destroy every client socket without DISCONNECT. */
  disconnectAll() {
    for (const client of [...this.clients]) {
      client.socket.destroy();
    }
  }

  connectedClientCount() {
    return [...this.clients].filter((client) => client.connectInfo).length;
  }

  subscriberCount(topic) {
    return [...this.clients].filter((client) => client.subscriptions.has(topic)).length;
  }

  /** Publish from the "cloud" side to subscribed clients. */
  async publish(topic, payload, options = {}) {
    const qos = options.qos ?? 0;
    for (const client of this.clients) {
      if (client.subscriptions.has(topic)) {
        this.deliver(client, topic, payload, qos);
      }
    }
  }

  deliver(client, topic, payload, qos = 0, retain = false) {
    const topicBytes = encodeUtf8String(topic);
    const payloadBytes = Buffer.from(payload, "utf8");
    const parts = [topicBytes];
    if (qos > 0) {
      this.nextPacketId = ((this.nextPacketId ?? 0) % 0xffff) + 1;
      parts.push(Buffer.from([(this.nextPacketId >> 8) & 0xff, this.nextPacketId & 0xff]));
    }
    parts.push(payloadBytes);
    const body = Buffer.concat(parts);
    client.socket.write(
      Buffer.concat([
        Buffer.from([0x30 | (qos << 1) | (retain ? 1 : 0)]),
        encodeRemainingLength(body.length),
        body
      ])
    );
  }

  route(topic, payload, retain) {
    this.messages.push({ topic, payload, retain: Boolean(retain) });
    if (retain) {
      this.retained.set(topic, payload);
    }
    for (const client of this.clients) {
      if (client.subscriptions.has(topic)) {
        this.deliver(client, topic, payload, 0);
      }
    }
  }

  handlePacket(client, packet) {
    const firstByte = packet.readUInt8(0);
    const packetType = firstByte >> 4;
    const payload = packetPayload(packet);

    if (packetType === 1) {
      const info = parseConnect(payload);
      client.connectInfo = info;
      this.connections.push(info);
      const refused =
        this.credentials &&
        (info.username !== this.credentials.username ||
          info.password !== this.credentials.password);
      client.socket.write(Buffer.from([0x20, 0x02, 0x00, refused ? 0x04 : 0x00]));
      if (refused) {
        client.socket.end();
      }
      return;
    }

    if (packetType === 8) {
      const packetId = payload.readUInt16BE(0);
      const topic = readUtf8(payload, 2);
      const requestedQos = payload.readUInt8(topic.next);
      client.subscriptions.add(topic.value);
      client.socket.write(
        Buffer.from([0x90, 0x03, (packetId >> 8) & 0xff, packetId & 0xff, Math.min(requestedQos, 1)])
      );
      const retained = this.retained.get(topic.value);
      if (retained !== undefined) {
        this.deliver(client, topic.value, retained, 0, true);
      }
      return;
    }

    if (packetType === 3) {
      const qos = (firstByte & 0b0110) >> 1;
      const retain = (firstByte & 0b1) !== 0;
      const topic = readUtf8(payload, 0);
      let cursor = topic.next;
      let packetId;
      if (qos > 0) {
        packetId = payload.readUInt16BE(cursor);
        cursor += 2;
      }
      const message = payload.subarray(cursor).toString("utf8");
      this.route(topic.value, message, retain);
      if (qos === 1 && !this.withholdPubAcks) {
        this.pubAcksSent += 1;
        client.socket.write(Buffer.from([0x40, 0x02, (packetId >> 8) & 0xff, packetId & 0xff]));
      }
      return;
    }

    if (packetType === 12) {
      client.socket.write(Buffer.from([0xd0, 0x00]));
      return;
    }

    if (packetType === 14) {
      client.graceful = true;
      client.socket.end();
    }
  }
}
