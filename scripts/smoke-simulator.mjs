// End-to-end in-process smoke scenario:
//   cluster bring-up -> telemetry published -> node fault -> alert published
//   -> remote command over MQTT -> acknowledgement -> fault clears.
// Exits non-zero if any step does not behave as expected.
import { commandsTopic, wrapCommand } from "@clusterstore/contracts";
import { createBridgeRuntime } from "../tests/support/in-memory-runtime.mjs";

const failures = [];
function check(condition, message) {
  if (!condition) {
    failures.push(message);
  }
}

const runtime = createBridgeRuntime();
const ems = runtime.emsRuntime;
await runtime.bridge.bindCommandSubscription();

// 1. Bring-up: run until the startup sequencer hands over to dispatch.
let snapshot;
for (let cycle = 0; cycle < 30; cycle += 1) {
  snapshot = await ems.controller.runCycle();
  if (snapshot.clusterMode === "normal_dispatch") {
    break;
  }
  ems.clock.advanceMs(1_000);
}
check(snapshot.clusterMode === "normal_dispatch", `bring-up ended in ${snapshot.clusterMode}`);

// 2. Telemetry reaches MQTT.
await runtime.bridge.publishCycle();
const telemetryCount = runtime.mqtt.messages.filter((m) => m.topic.endsWith("/telemetry")).length;
check(telemetryCount >= 1, "no telemetry message was published");

// 3. Node fault -> degraded mode and an alert on MQTT.
ems.canBus.nodes[1].faultFlags = ["over_temperature"];
ems.clock.advanceMs(1_000);
snapshot = await ems.controller.runCycle();
check(snapshot.clusterMode === "degraded", `fault did not degrade the cluster (${snapshot.clusterMode})`);
await runtime.bridge.publishCycle();
const openedAlerts = runtime.mqtt.messages.filter(
  (m) => m.topic.endsWith("/alerts") && m.payload.includes("\"opened\"")
);
check(openedAlerts.length >= 1, "no 'opened' alert was published for the node fault");

// 4. Remote command over MQTT -> accepted + completed acknowledgements.
const now = ems.clock.now();
const incidentKey = snapshot.activeFaults[0]?.incidentKey;
const command = {
  id: "smoke-ack-1",
  idempotencyKey: "smoke-ack-1",
  sequence: 1,
  type: "acknowledge_alarm",
  createdAt: now.toISOString(),
  expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  requestedBy: "operator@smoke",
  target: { siteId: "site-alpha", clusterId: "cluster-01" },
  authorization: {
    tokenId: "smoke-token",
    role: "operator",
    scopes: ["cluster:acknowledge_alarm"],
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString()
  },
  payload: { incidentKeys: incidentKey ? [incidentKey] : [] }
};
await runtime.mqtt.emit(
  commandsTopic("site-alpha", "cluster-01"),
  JSON.stringify(wrapCommand(now.toISOString(), command))
);
const ackStatuses = runtime.commandLedger.acks.map((ack) => ack.status);
check(
  JSON.stringify(ackStatuses) === JSON.stringify(["accepted", "completed"]),
  `unexpected command acknowledgements: ${JSON.stringify(ackStatuses)}`
);

// 5. Fault clears -> back to normal dispatch.
ems.canBus.nodes[1].faultFlags = [];
ems.clock.advanceMs(1_000);
snapshot = await ems.controller.runCycle();
check(snapshot.clusterMode === "normal_dispatch", `cluster did not recover (${snapshot.clusterMode})`);

const summary = {
  clusterMode: snapshot.clusterMode,
  telemetryMessages: runtime.mqtt.messages.filter((m) => m.topic.endsWith("/telemetry")).length,
  alertMessages: runtime.mqtt.messages.filter((m) => m.topic.endsWith("/alerts")).length,
  commandAcks: ackStatuses,
  watchdogKicks: ems.watchdog.kickCount,
  failures
};
console.log(JSON.stringify(summary, null, 2));

if (failures.length > 0) {
  console.error(`SMOKE FAILED: ${failures.length} check(s) failed.`);
  process.exitCode = 1;
} else {
  console.log("SMOKE PASSED");
}
