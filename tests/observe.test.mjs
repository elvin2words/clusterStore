// ClusterStore Observe (Milestone 2) tests: read-only structure, crash-safe
// local log, durable uplink with application-level acks, offline page.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandsTopic } from "../packages/contracts/src/index.ts";
import { MqttTcpClient } from "../services/utilitycore-bridge/src/mqtt-client.ts";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
import {
  AckCursor,
  ListenOnlyCanSource,
  ModbusRtuPassiveDecoder,
  ModbusRtuPassiveSource,
  ModbusTcpObserveSource,
  ObserveRuntime,
  ReadOnlyModbusTcpClient,
  ReferenceIngestReceiver,
  ReplaySource,
  SampleLog,
  assertRtuPassive,
  crc16Modbus,
  observeAckTopic,
  observeRecordsTopic,
  validateObserveConfig,
  writeLikeMethods
} from "../services/observe/src/index.ts";
import { FakeModbusServer } from "./support/fake-modbus-server.mjs";
import { FakeMqttBroker } from "./support/fake-mqtt-broker.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

async function workspace(prefix) {
  return mkdtemp(path.join(tmpdir(), `cs-observe-${prefix}-`));
}

async function waitFor(condition, { timeoutMs = 10_000, intervalMs = 20, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitFor(${what}) timed out after ${String(timeoutMs)} ms`);
}

function sample(i, overrides = {}) {
  return {
    kind: "sample",
    sourceId: "s",
    simulated: true,
    sampledAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    readings: [{ signal: "battery_voltage_v", value: 51 + i / 1000, unit: "V", source: "measured", quality: "good" }],
    ...overrides
  };
}

function snapshot(i, readings) {
  return {
    sourceId: "replay",
    simulated: true,
    sampledAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i * 10)).toISOString(),
    readings
  };
}

function baseConfig(dir, extra = {}) {
  return {
    profile: "observe",
    siteId: "site-alpha",
    deviceId: "obs-001",
    sampleIntervalMs: 10_000,
    sources: [{ kind: "replay", id: "replay", path: "unused" }],
    log: { directory: path.join(dir, "log"), maxSegmentBytes: 8 * 1024, maxTotalBytes: 1024 * 1024 },
    cursorPath: path.join(dir, "cursor.json"),
    ...extra
  };
}

function mqttClient(endpoint, clientId) {
  return new MqttTcpClient({
    kind: "mqtt-tcp",
    host: endpoint.host,
    port: endpoint.port,
    clientId,
    ackTimeoutMs: 2_000,
    connectTimeoutMs: 5_000,
    reconnect: { initialDelayMs: 50, maxDelayMs: 200 }
  });
}

// ----------------------------------------------------------- structure ----

test("Observe config refuses any command or control section and non-passive RTU", () => {
  const ok = baseConfig("x");
  assert.deepEqual(validateObserveConfig(ok), []);
  for (const key of ["remoteCommands", "commands", "authorizer", "commandLedger", "emsApi"]) {
    assert.match(validateObserveConfig({ ...ok, [key]: {} }).join(" "), /no command or control path/);
  }
  assert.match(validateObserveConfig({ ...ok, profile: "ems" }).join(" "), /profile must be 'observe'/);
  assert.match(
    validateObserveConfig({ ...ok, sources: [{ kind: "modbus-rtu-passive", id: "r", mode: "master" }] }).join(" "),
    /single-master/
  );
  assert.throws(() => assertRtuPassive({ kind: "modbus-rtu-passive", mode: "poll" }), /single-master/);
  assert.throws(() => new ObserveRuntime({ config: { ...ok, remoteCommands: {} } }), /no command or control path/);
});

test("No Observe source or client exposes a write-like method", () => {
  const noopIface = { onFrame() {}, async start() {}, async stop() {} };
  const noopTap = { onBytes() {}, async start() {}, async stop() {} };
  const instances = {
    ReadOnlyModbusTcpClient: new ReadOnlyModbusTcpClient({ host: "127.0.0.1", port: 1, unitId: 1 }),
    ModbusTcpObserveSource: new ModbusTcpObserveSource({
      kind: "modbus-tcp", id: "m", host: "127.0.0.1", port: 1, unitId: 1, registerMapProvenance: "test", signals: []
    }),
    ReplaySource: new ReplaySource("r", []),
    ListenOnlyCanSource: new ListenOnlyCanSource({ id: "c", decoderProvenance: "test", decoders: [], maxAgeMs: 1 }, noopIface),
    ModbusRtuPassiveSource: new ModbusRtuPassiveSource(
      { kind: "modbus-rtu-passive", id: "r", mode: "passive-tap", unitId: 1, registerMapProvenance: "test", signals: [], maxAgeMs: 1 },
      noopTap
    ),
    ModbusRtuPassiveDecoder: new ModbusRtuPassiveDecoder()
  };
  for (const [name, instance] of Object.entries(instances)) {
    assert.deepEqual(writeLikeMethods(instance), [], `${name} must have no write path`);
  }
});

test("Observe Modbus source only ever puts read function codes (0x03/0x04) on the wire", async () => {
  const server = new FakeModbusServer({ 100: 512, 101: 0xfff6, 200: 1, 300: 0x0001, 301: 0x86a0 });
  const endpoint = await server.start();
  try {
    const source = new ModbusTcpObserveSource({
      kind: "modbus-tcp",
      id: "inverter",
      host: endpoint.host,
      port: endpoint.port,
      unitId: 1,
      registerMapProvenance: "TEST FIXTURE: not a vendor register map",
      signals: [
        { signal: "battery_voltage_v", unit: "V", source: "measured", functionCode: 3, address: 100, type: "u16", scale: 0.1 },
        { signal: "battery_current_a", unit: "A", source: "measured", functionCode: 3, address: 101, type: "i16", scale: 0.1 },
        { signal: "grid_available", unit: "bool", source: "device_reported", functionCode: 4, address: 200, type: "bool" },
        { signal: "load_power_w", unit: "W", source: "measured", functionCode: 4, address: 300, type: "u32",
          plausibility: { hard: [0, 50_000] } }
      ]
    });
    for (let cycle = 0; cycle < 5; cycle += 1) {
      const snap = await source.read();
      const values = Object.fromEntries(snap.readings.map((r) => [r.signal, r]));
      assert.ok(Math.abs(values.battery_voltage_v.value - 51.2) < 1e-9);
      assert.ok(Math.abs(values.battery_current_a.value - -1.0) < 1e-9);
      assert.equal(values.grid_available.value, true);
      assert.equal(values.load_power_w.value, 100_000);
      assert.equal(values.load_power_w.quality, "bad", "100 kW is outside the hard range");
    }
    const client = new ReadOnlyModbusTcpClient(endpoint);
    await assert.rejects(() => client.readRegisters(0x06, 1, 1), /not a read/);
    await assert.rejects(() => client.readRegisters(0x10, 1, 1), /not a read/);
    assert.ok(server.functionCodes.length >= 20);
    assert.deepEqual([...new Set(server.functionCodes)].sort(), [3, 4]);
    assert.deepEqual(server.getWrites(), []);
  } finally {
    await server.stop();
  }
});

test("Listen-only CAN source decodes frames and never transmits", async () => {
  let now = 1_000;
  let handler;
  const sent = [];
  const iface = {
    onFrame(h) { handler = h; },
    async start() {},
    async stop() {},
    // A real driver might have this; Observe must never call it.
    send(frame) { sent.push(frame); }
  };
  const source = new ListenOnlyCanSource(
    {
      id: "bms-can",
      decoderProvenance: "TEST FIXTURE: synthetic frame, not a vendor protocol",
      maxAgeMs: 2_000,
      decoders: [{
        signal: "battery_voltage_v", unit: "V", source: "device_reported", canId: 0x123,
        decode: (data) => ((data[0] | (data[1] << 8)) / 100)
      }]
    },
    iface,
    () => now
  );
  await source.start();
  let snap = await source.read();
  assert.equal(snap.readings[0].quality, "bad", "no frame yet");
  handler({ id: 0x123, data: Uint8Array.from([0x00, 0x14]), receivedAtMs: now });
  snap = await source.read();
  assert.equal(snap.readings[0].value, 51.2);
  assert.equal(snap.readings[0].quality, "good");
  now += 5_000;
  snap = await source.read();
  assert.equal(snap.readings[0].quality, "bad");
  assert.ok(snap.readings[0].reasons.includes("stale"));
  assert.equal(sent.length, 0, "no CAN frame was ever sent");
});

function rtuFrame(bytes) {
  const body = Uint8Array.from(bytes);
  const crc = crc16Modbus(body);
  return Uint8Array.from([...body, crc & 0xff, crc >>> 8]);
}

test("Modbus RTU passive decoder pairs the existing master's reads and ignores its writes", () => {
  assert.equal(crc16Modbus(new TextEncoder().encode("123456789")), 0x4b37);
  const stream = [
    0x55, 0xaa, // line noise
    ...rtuFrame([0x01, 0x03, 0x00, 0x64, 0x00, 0x02]), // master: read 2 holding regs @100
    ...rtuFrame([0x01, 0x03, 0x04, 0x02, 0x00, 0xff, 0xf6]), // slave: 512, 0xfff6
    ...rtuFrame([0x01, 0x06, 0x00, 0x10, 0x00, 0x01]), // master writes reg 16 (not ours)
    ...rtuFrame([0x01, 0x06, 0x00, 0x10, 0x00, 0x01]), // echo
    ...rtuFrame([0x01, 0x04, 0x03, 0x00, 0x00, 0x01]), // read input reg @0x0300 (addrHi=3 edge case)
    ...rtuFrame([0x01, 0x04, 0x02, 0x00, 0x01])
  ];
  const decoder = new ModbusRtuPassiveDecoder();
  const transactions = [];
  // Feed in awkward chunks, as a USB serial adapter would.
  for (let offset = 0; offset < stream.length; offset += 3) {
    transactions.push(...decoder.push(Uint8Array.from(stream.slice(offset, offset + 3)), offset));
  }
  assert.equal(transactions.length, 2);
  assert.deepEqual(transactions[0].registers, [512, 0xfff6]);
  assert.equal(transactions[0].address, 100);
  assert.equal(transactions[1].functionCode, 4);
  assert.equal(transactions[1].address, 0x0300);
  assert.deepEqual(transactions[1].registers, [1]);
  assert.equal(decoder.skippedBytes, 2);
});

// ------------------------------------------------------------- the log ----

test("Sample log: append, rotate, read across segments, reopen continues the sequence", async () => {
  const dir = await workspace("log");
  try {
    let log = await SampleLog.open({ directory: dir, maxSegmentBytes: 2_048, maxTotalBytes: 1024 * 1024 });
    for (let i = 1; i <= 60; i += 1) {
      const record = await log.append(sample(i));
      assert.equal(record.seq, i);
    }
    assert.ok(log.stats().segments > 1, "rotated");
    const all = await log.read(1, 1_000);
    assert.deepEqual(all.map((r) => r.seq), Array.from({ length: 60 }, (_, i) => i + 1));
    assert.deepEqual((await log.read(41, 5)).map((r) => r.seq), [41, 42, 43, 44, 45]);
    await log.close();
    log = await SampleLog.open({ directory: dir, maxSegmentBytes: 2_048, maxTotalBytes: 1024 * 1024 });
    assert.equal((await log.append(sample(61))).seq, 61);
    await log.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Sample log truncates a torn or corrupt tail on open and never reuses a sequence number", async () => {
  const dir = await workspace("torn");
  try {
    let log = await SampleLog.open({ directory: dir });
    for (let i = 1; i <= 10; i += 1) {
      await log.append(sample(i));
    }
    await log.close();
    const [segment] = (await readdir(dir)).filter((n) => n.startsWith("seg-"));
    await appendFile(path.join(dir, segment), '0badc0de {"seq":11,"kind":"sam'); // torn write
    log = await SampleLog.open({ directory: dir });
    assert.ok(log.recovery.truncatedBytes > 0);
    assert.equal(log.headSeq(), 10);
    assert.equal((await log.append(sample(11))).seq, 11);
    await log.close();
    // A complete line with a wrong checksum is also rejected.
    await appendFile(path.join(dir, segment), `deadbeef ${JSON.stringify({ ...sample(12), seq: 12, recordedAt: "x" })}\n`);
    log = await SampleLog.open({ directory: dir });
    assert.equal(log.recovery.reason, "checksum mismatch");
    assert.equal(log.headSeq(), 11);
    await log.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Sample log is bounded and reports evictions, including unacknowledged records", async () => {
  const dir = await workspace("bound");
  try {
    let acked = 5;
    const log = await SampleLog.open({
      directory: dir, maxSegmentBytes: 1_024, maxTotalBytes: 4_096, ackedThroughSeq: () => acked
    });
    for (let i = 1; i <= 200; i += 1) {
      await log.append(sample(i));
    }
    const stats = log.stats();
    assert.ok(stats.bytes <= 4_096 + 1_024, `bounded (${String(stats.bytes)} bytes)`);
    assert.ok(stats.tailSeq > 1, "oldest records evicted");
    const evictions = (await log.read(1, 10_000)).filter((r) => r.kind === "evicted");
    assert.ok(evictions.length > 0, "eviction is recorded, never silent");
    const latest = evictions.at(-1);
    // Oldest-first eviction: every seq 1..latest.toSeq is gone, and the
    // latest marker accounts for all of them (earlier markers may be gone too).
    assert.equal(latest.cumulativeEvictedRecords, latest.toSeq);
    assert.equal(latest.cumulativeUnacknowledgedEvicted, latest.toSeq - acked);
    assert.equal(log.tailSeq(), latest.toSeq + 1);
    await log.close();
    const reopened = await SampleLog.open({ directory: dir, maxSegmentBytes: 1_024, maxTotalBytes: 4_096 });
    assert.equal(reopened.stats().evictedRecords, latest.cumulativeEvictedRecords, "totals survive restart");
    await reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Process kill mid-write: every acknowledged append survives; the log reopens cleanly", async () => {
  const dir = await workspace("kill");
  try {
    for (let round = 0; round < 3; round += 1) {
      const acked = [];
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--conditions=source", path.join(here, "support", "observe-log-writer.mjs"), dir],
        { stdio: ["ignore", "pipe", "inherit"] }
      );
      let buffer = "";
      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (line.startsWith("ACK ")) acked.push(Number(line.slice(4)));
        }
      });
      const target = 150 + Math.floor(Math.random() * 150);
      await waitFor(() => acked.length >= target, { timeoutMs: 60_000, what: "child appends" });
      child.kill("SIGKILL"); // no chance to flush or close
      await new Promise((resolve) => child.once("exit", resolve));

      const log = await SampleLog.open({ directory: dir, maxSegmentBytes: 64 * 1024, maxTotalBytes: 64 * 1024 * 1024 });
      const seqs = new Set((await log.read(1, 1_000_000)).map((r) => r.seq));
      for (const seq of acked) {
        assert.ok(seqs.has(seq), `acknowledged seq ${String(seq)} lost (round ${String(round)})`);
      }
      assert.ok(log.headSeq() >= Math.max(...acked));
      await log.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --------------------------------------------------------- the uplink ----

async function uplinkFixture({ dropAcks = 0, ackTimeoutMs = 500 } = {}) {
  const dir = await workspace("uplink");
  const broker = new FakeMqttBroker();
  const endpoint = await broker.start();
  const deviceTransport = mqttClient(endpoint, "obs-001");
  const cloudTransport = mqttClient(endpoint, "utilitycore-ingest");
  const receiver = new ReferenceIngestReceiver({
    siteId: "site-alpha", deviceId: "obs-001", transport: cloudTransport, dropAcks
  });
  await receiver.start();
  const snapshots = Array.from({ length: 120 }, (_, i) =>
    snapshot(i, [{ signal: "grid_available", value: true, unit: "bool", source: "device_reported", quality: "good" }])
  );
  const runtime = new ObserveRuntime({
    config: baseConfig(dir, { uplink: { mqtt: {}, ackTimeoutMs, pumpIntervalMs: 20, maxInFlight: 25 } }),
    sources: [new ReplaySource("replay", snapshots)],
    transport: deviceTransport
  });
  await runtime.start({ schedule: false });
  const f = { dir, broker, endpoint, receiver, runtime, cloudTransport, deviceTransport };
  f.cleanup = async () => {
    await runtime.stop().catch(() => {});
    await cloudTransport.close().catch(() => {});
    await f.broker.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  };
  return f;
}

test("Observe subscribes only to its ingest-ack topic, never to a command topic", async () => {
  const f = await uplinkFixture();
  try {
    await waitFor(() => f.broker.subscriberCount(observeAckTopic("site-alpha", "obs-001")) === 1, { what: "ack subscription" });
    assert.deepEqual(f.deviceTransport.subscribedTopics(), [observeAckTopic("site-alpha", "obs-001")]);
    assert.equal(f.broker.subscriberCount(commandsTopic("site-alpha", "obs-001")), 0);
    assert.equal(f.broker.subscriberCount(commandsTopic("site-alpha", "cluster-01")), 0);
  } finally {
    await f.cleanup();
  }
});

test("Broker outage: records keep logging locally and are all delivered after reconnect", async () => {
  const f = await uplinkFixture();
  try {
    for (let i = 0; i < 30; i += 1) await f.runtime.runCycle();
    await waitFor(() => f.runtime.cursor.get() === f.runtime.log.headSeq(), { what: "initial drain" });

    await f.broker.stop(); // outage: both device and cloud lose the broker
    for (let i = 0; i < 60; i += 1) await f.runtime.runCycle();
    const headDuringOutage = f.runtime.log.headSeq();
    assert.ok(f.runtime.cursor.get() < headDuringOutage, "records are backlogged, not dropped");
    assert.ok(f.runtime.uplink.stats().backlog > 0);

    const restarted = new FakeMqttBroker();
    await restarted.start({ port: f.endpoint.port });
    f.broker = restarted;
    for (let i = 0; i < 30; i += 1) await f.runtime.runCycle();
    await waitFor(() => f.runtime.cursor.get() === f.runtime.log.headSeq(), { timeoutMs: 20_000, what: "post-outage drain" });

    const head = f.runtime.log.headSeq();
    for (let seq = 1; seq <= head; seq += 1) {
      assert.ok(f.receiver.stored.has(seq) || f.receiver.declaredMissing.has(seq), `seq ${String(seq)} unaccounted`);
    }
    assert.equal(f.receiver.declaredMissing.size, 0);
    // The cursor is durable: a fresh process sees the same value.
    assert.equal((await AckCursor.open(path.join(f.dir, "cursor.json"))).get(), head);
  } finally {
    await f.cleanup();
  }
});

test("Broker down at boot: the uplink retries its subscription and drains once the broker appears", async () => {
  const dir = await workspace("uplink-boot");
  // Reserve a port, then free it so nothing is listening when Observe starts.
  const probe = new FakeMqttBroker();
  const endpoint = await probe.start();
  await probe.stop();
  const deviceTransport = new MqttTcpClient({
    kind: "mqtt-tcp", host: endpoint.host, port: endpoint.port, clientId: "obs-001",
    ackTimeoutMs: 500, connectTimeoutMs: 300, reconnect: { initialDelayMs: 50, maxDelayMs: 200 }
  });
  const snapshots = Array.from({ length: 40 }, (_, i) =>
    snapshot(i, [{ signal: "grid_available", value: true, unit: "bool", source: "device_reported", quality: "good" }])
  );
  const runtime = new ObserveRuntime({
    config: baseConfig(dir, { uplink: { mqtt: {}, ackTimeoutMs: 300, pumpIntervalMs: 20, maxInFlight: 25 } }),
    sources: [new ReplaySource("replay", snapshots)],
    transport: deviceTransport
  });
  let broker;
  let cloudTransport;
  const quiet = console.error;
  console.error = () => {}; // expected connection errors while the broker is down
  try {
    await runtime.start({ schedule: false });
    for (let i = 0; i < 20; i += 1) await runtime.runCycle();
    await sleep(600); // longer than connectTimeoutMs: the first subscription attempt has failed
    assert.equal(runtime.uplink.stats().subscribed, false);
    assert.equal(runtime.cursor.get(), 0);

    broker = new FakeMqttBroker();
    await broker.start({ port: endpoint.port });
    cloudTransport = mqttClient({ host: endpoint.host, port: endpoint.port }, "utilitycore-ingest");
    const receiver = new ReferenceIngestReceiver({ siteId: "site-alpha", deviceId: "obs-001", transport: cloudTransport });
    await receiver.start();
    for (let i = 0; i < 20; i += 1) await runtime.runCycle();
    await waitFor(() => runtime.uplink.stats().subscribed, { what: "ack subscription after boot outage" });
    await waitFor(() => runtime.cursor.get() === runtime.log.headSeq(), { timeoutMs: 20_000, what: "drain after boot outage" });
    for (let seq = 1; seq <= runtime.log.headSeq(); seq += 1) {
      assert.ok(receiver.stored.has(seq), `seq ${String(seq)} not delivered`);
    }
  } finally {
    console.error = quiet;
    await runtime.stop().catch(() => {});
    await cloudTransport?.close().catch(() => {});
    await broker?.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("Duplicate delivery: lost ingest acks cause resends; the receiver stores each record once", async () => {
  const f = await uplinkFixture({ dropAcks: 30, ackTimeoutMs: 300 });
  try {
    for (let i = 0; i < 40; i += 1) await f.runtime.runCycle();
    await waitFor(() => f.runtime.cursor.get() === f.runtime.log.headSeq(), { timeoutMs: 20_000, what: "drain with ack loss" });
    const head = f.runtime.log.headSeq();
    assert.equal(f.receiver.stored.size, head, "each record stored exactly once");
    assert.ok(f.runtime.uplink.stats().resendRounds >= 1, "device resent after ack timeout");
    assert.ok(f.receiver.duplicates > 0, "receiver saw and ignored duplicates");

    // A broker-level redelivery of an already stored envelope is also ignored.
    const before = f.receiver.duplicates;
    const [first] = await f.runtime.log.read(1, 1);
    await f.receiver.onRecord(JSON.stringify({
      schema: "clusterstore.observe.record/1", eventId: "obs-001:1", siteId: "site-alpha", deviceId: "obs-001", seq: 1, record: first
    }));
    assert.equal(f.receiver.duplicates, before + 1);
    assert.equal(f.receiver.stored.size, head);
  } finally {
    await f.cleanup();
  }
});

test("A forged ack beyond the device's own head cannot advance the cursor past real records", async () => {
  const f = await uplinkFixture();
  try {
    for (let i = 0; i < 5; i += 1) await f.runtime.runCycle();
    await waitFor(() => f.runtime.cursor.get() === f.runtime.log.headSeq(), { what: "drain" });
    await f.cloudTransport.publish(
      observeAckTopic("site-alpha", "obs-001"),
      JSON.stringify({ schema: "clusterstore.observe.ack/1", deviceId: "obs-001", ackedThroughSeq: 1_000_000 })
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(f.runtime.cursor.get(), f.runtime.log.headSeq());
  } finally {
    await f.cleanup();
  }
});

// -------------------------------------------------------- runtime + UI ----

test("Runtime writes gap markers for source failures and restarts, with quality flags", async () => {
  const dir = await workspace("gaps");
  try {
    let fail = false;
    let t = 0;
    const flaky = {
      id: "inverter",
      simulated: false,
      async read() {
        t += 10;
        if (fail) throw new Error("timeout");
        return {
          sourceId: "inverter", simulated: false,
          sampledAt: new Date(Date.UTC(2026, 0, 1, 0, 0, t)).toISOString(),
          readings: [{ signal: "battery_temperature_c", value: 95, unit: "degC", source: "measured", quality: "bad", reasons: ["out_of_hard_range"] }]
        };
      }
    };
    let now = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));
    const runtime = new ObserveRuntime({ config: baseConfig(dir), sources: [flaky], now: () => now });
    await runtime.start({ schedule: false });
    await runtime.runCycle();
    fail = true;
    await runtime.runCycle();
    await runtime.runCycle();
    let state = runtime.state();
    assert.ok(state.alarms.some((a) => a.code === "source_unreachable"));
    assert.equal(state.dataQuality.overall, "bad");
    fail = false;
    const written = await runtime.runCycle();
    const gap = written.find((r) => r.kind === "gap");
    assert.equal(gap.reason, "source_error");
    assert.equal(gap.from, "2026-01-01T00:00:10.000Z");
    assert.equal(gap.to, "2026-01-01T00:00:40.000Z");
    await runtime.stop();

    now = new Date(Date.UTC(2026, 0, 1, 2, 0, 0)); // observer was off for two hours
    const again = new ObserveRuntime({ config: baseConfig(dir), sources: [flaky], now: () => now });
    await again.start({ schedule: false });
    const records = await again.log.read(1, 1_000);
    const offline = records.find((r) => r.kind === "gap" && r.reason === "observer_offline");
    assert.ok(offline, "restart writes an observer_offline gap");
    assert.equal(offline.from, "2026-01-01T00:00:40.000Z");
    state = again.state();
    assert.equal(state.controlAuthority, "observable");
    await again.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Local page is self-contained, labels simulated data, and the HTTP API is read-only", async () => {
  const dir = await workspace("http");
  try {
    const runtime = new ObserveRuntime({
      config: baseConfig(dir, { http: { host: "127.0.0.1", port: 0 } }),
      sources: [new ReplaySource("replay", [
        snapshot(1, [
          { signal: "grid_available", value: false, unit: "bool", source: "device_reported", quality: "good" },
          { signal: "load_power_w", value: 1800, unit: "W", source: "measured", quality: "good" }
        ])
      ])]
    });
    await runtime.start({ schedule: false });
    await runtime.runCycle();
    const html = await (await fetch(`${runtime.address}/`)).text();
    assert.match(html, /SIMULATED DATA/);
    assert.match(html, /cannot control equipment/);
    assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=|https?:\/\//, "no external assets");
    const state = await (await fetch(`${runtime.address}/api/state`)).json();
    assert.equal(state.simulated, true);
    assert.equal(state.outage, "outage");
    assert.equal(state.intelligence.autonomy.status, "insufficient_evidence");
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = await fetch(`${runtime.address}/api/state`, { method });
      assert.equal(response.status, 405, `${method} must be refused`);
    }
    const records = await (await fetch(`${runtime.address}/api/records?from=1`)).json();
    assert.ok(records.some((r) => r.kind === "sample"));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------- runner ----

let failures = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}`);
    console.error(error);
  }
}
if (failures > 0) {
  process.exitCode = 1;
}
