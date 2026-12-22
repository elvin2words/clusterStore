# ClusterStore: Full System and Repository Analysis

**Date:** 2026-12-22
**Scope:** All code, configs, scripts, tests and docs in this repository at commit `ca306b1` (branch `master`), checked against the aims and exit criteria the project set for itself.
**Method:** The docs were read and then checked against the source. Every runnable command was executed on a clean install on this workstation, and both daemons were booted. Claims were treated as unverified until code or a command run confirmed them.

---

## 1. Executive Summary

**Where ClusterStore is:** a well-designed **software prototype** of a clustered BESS control platform. The architecture is sound and coherent. The TypeScript EMS and bridge are real, runnable daemons with meaningful logic and 17 passing integration tests. The STM32 firmware has a credible structure: dual-slot boot, journal, CAN codec, contactor sequencing and HAL drivers.

**Where it is not:** it is **not yet pilot-ready**, and the docs overstate it in several places. The most important corrections to the docs:

1. **No real hardware I/O exists on the controller.** The "live" CAN path is a script that reads and writes JSON files ([scripts/clusterstore-can-adapter.mjs](../scripts/clusterstore-can-adapter.mjs)). No SocketCAN or USB-CAN driver exists, and the CAN codec in `packages/contracts` is used only by tests. The hardware watchdog is also a JSON file. The HMI is console or file output. Modbus is TCP only, with no RTU.
2. **The clean-clone developer experience is broken.** `npm run start:ems`, `start:bridge`, `check:live-readiness`, `smoke:stack` and `audit:full` all fail, because they reference `example.*.json` config files that were never committed under that name. `npm ci` fails on any Node version other than exactly 25.6.1. `npm test` fails on a fresh install until `npm run build` has run.
3. **No CI exists.** The commit `a69d1c8` says it adds `.github/workflows/ci.yml`, but that file was never committed.
4. **The safety and resilience claims are weaker than described.** The watchdog is kicked at the *start* of every cycle, so a controller that fails on every cycle never trips it. Telemetry "ack-based replay" runs over MQTT QoS 0, so "confirmed" only means the socket write was called. Command "authorization" is unsigned metadata that any publisher can forge.
5. **The native node is not functional as a battery node.** SoC is hard-coded to 50%, and there is no BMS or AFE interface. The "firmware binding" tests run against a JavaScript model, not the C code. The C tests were never run in CI and cannot run on this workstation (no CMake or GCC).

**Overall:** Phase 0 (architecture and contracts) is **met**. Phase 1 (first hardware validation) is **not started** in any verifiable way. Of the **10 pilot exit criteria, 0 are fully met**: 4 are partially met in software and 6 are open (§6).

The good news: the remaining work is well understood. The architecture does not need to be redone. Stage 0 of the roadmap (§11) repairs the baseline in about a week. After that the critical path is CAN hardware I/O, the first real inverter, and the first overlay vendor.

---

## 2. What ClusterStore Is: System Understanding

### 2.1 Purpose

ClusterStore is the coordination and operations layer for a **cluster of battery storage nodes** that share a DC bus. It is **not a BMS**: each node keeps its own cell protection. ClusterStore:

- admits nodes to the shared bus safely (precharge, voltage-window checks, SoC equalization)
- splits charge and discharge current across nodes (equal, SoC-weighted or temperature-weighted)
- isolates faulty nodes and keeps running in degraded mode
- presents the whole cluster as **one asset** to the UtilityCore fleet platform over MQTT/LTE
- accepts remote commands (force charge/discharge, dispatch mode, maintenance) with safety guardrails

The commercial goal is **Modular Battery-as-a-Service (MaaS)**: many sites run as one fleet from UtilityCore.

### 2.2 Two node modes that converge at the EMS

| Mode | What it is | Commercial role |
|---|---|---|
| **A: Native** | PowerHive hardware on an STM32G474. ClusterStore owns the firmware (CAN, FSM, contactors, OTA, journal). | Long-term first-party product |
| **B: Overlay** | An adapter wraps an existing Victron, Pylontech, Growatt or Deye BESS through Modbus or CAN-BMS. | **Faster path to revenue** (retrofit) |

Both modes are meant to produce identical `NodeStatusFrame` data and accept identical `NodeCommandFrame` commands, so the EMS cannot tell them apart.

### 2.3 Runtime layers and data flow

```
UtilityCore (cloud)  ◄── MQTT/TLS over LTE ──►  utilitycore-bridge (daemon, :8082)
                                                     │  HTTP (localhost)
                                                     ▼
                                                cluster-ems (daemon, :8081)
                                     ┌───────────────┼────────────────┬──────────────┐
                                CAN port        Modbus TCP        Watchdog port    HMI port
                                     │               │                 │              │
                       [today: JSON-file shim]  [real TCP client]  [JSON file]   [console/file]
                                     │
                        Nodes: native STM32G474 firmware │ overlay adapter (EMS-side seam only)
```

**EMS control cycle** (default 1 s) in [ems-controller.ts](../services/cluster-ems/src/ems-controller.ts):
kick watchdog → read node statuses and inverter state → evaluate faults and isolate nodes → (maintenance | startup sequencer | dispatch) → write node commands and inverter setpoint → record alerts → build telemetry → render HMI.

**Command path:** UtilityCore → MQTT `cluster/{site}/{cluster}/cmd` → bridge validation (target, TTL, scopes, idempotency ledger, authorizer) → HTTP `POST /commands` to EMS → EMS validation → applied → ack on `cluster/{site}/{cluster}/cmd_ack`.

**Telemetry path:** EMS snapshot → bridge → MQTT `.../telemetry` (or the file-backed buffer when LTE is down) → replay on reconnect. Alerts go to `.../alerts`. Local SCADA receives a file write.

### 2.4 Repository map

| Path | What it is | Size |
|---|---|---|
| `packages/contracts` | Shared TS types, 8-byte CAN codec, MQTT topics and envelopes | ~680 LOC |
| `services/cluster-ems` | EMS: controller, startup sequencer, dispatch, fault manager, runtime adapters, HTTP daemon, overlay `bms-adapter` | ~3,400 LOC |
| `services/utilitycore-bridge` | Bridge: hand-written MQTT 3.1.1 client, command router, buffer, ledger, HTTP daemon | ~1,870 LOC |
| `firmware/node-firmware` | **The C runtime actually linked into the STM32 images** (`cluster_*`) | ~3,600 LOC |
| `firmware/clusterstore-firmware` | CMake workspace: `lib/` (`cs_*`, **test-only duplicates**), STM32G474 BSP and HAL drivers, app and boot images, C tests, vendored STM32Cube (~5,700 files) | ~2,800 LOC own code |
| `scripts/` | CAN and watchdog JSON shims, readiness checker, smoke scripts, Mosquitto launcher, audit script | ~1,600 LOC |
| `tests/` | 17 integration tests, 4 overlay tests, 3 "firmware binding" tests (JS model), fakes | ~2,400 LOC |
| `docs/` + root `*.md` | 23 documents, ~9,000 lines, with heavy overlap (§8) | |

---

## 3. Stated Aims, Objectives and End Goals

Taken from `clusterStore.md`, `docs/clusterstore-master-plan.md`, `docs/capability-map.md` and `docs/next-development-roadmap.md`.

**Aim:** a controller-ready clustered BESS platform with a runnable EMS, a runnable UtilityCore bridge, a reproducible native STM32 firmware path, and a practical deployment path into real CAN, Modbus, MQTT, LTE and cloud environments. It should then scale to a multi-site MaaS fleet.

**Delivery phases (as planned):**

| Phase | Content |
|---|---|
| 0 Foundation | Contracts, EMS logic, bridge, portable firmware, ARM build, tests, CI |
| 1 First hardware validation | HAL binding, NUCLEO CAN bench, firmware convergence, first inverter, real Mosquitto, HIL for key failures |
| 2 Pilot readiness | Commissioning, persistent controller state, mTLS and provisioning, durable queue, first overlay vendor, alarm lifecycle |
| 3 Commercial rollout | Signed OTA, config management, UtilityCore asset model and dashboards, multi-site, billing-grade metering, field tooling |
| 4 Differentiation | Predictive faults, tariff-aware policy, self-healing, MaaS billing, multi-inverter |

**Pilot exit criteria (10)** and **commercial exit criteria (8)** are scored in §6.

---

## 4. Verification Performed (2026-12-22)

Environment: Windows 11, Node **24.22.1** / npm 11.19.1. No CMake, GCC, arm-none-eabi-gcc or Mosquitto on PATH.

| Command | Result | Note |
|---|---|---|
| `npm ci` | **FAIL** | `.npmrc` has `engine-strict=true` and `package.json` pins Node to exactly `25.6.1` |
| `npm ci --engine-strict=false` | pass | |
| `npm test` (fresh install) | **FAIL** | `@clusterstore/contracts` resolves to `dist/index.js`, which does not exist until a build has run |
| `npm run check` | pass | TypeScript clean |
| `npm run build` | pass | |
| `npm test` (after build) | **17/17 pass** | |
| `npm run test:overlay-adapter` | 4/4 pass | |
| `npm run test:firmware-binding` | 3/3 pass | Tests a **JavaScript re-implementation** ([tests/support/firmware-binding-runtime.mjs](../tests/support/firmware-binding-runtime.mjs)), not the C code |
| `npm run sim:smoke` | "pass" | Has **no assertions**. It prints a summary only: no fault injection, no command, exit code is always 0 |
| `npm run start:ems` / `start:bridge` | **FAIL** | `EMS config file not found: .../example.daemon.json` |
| `npm run check:live-readiness` | **FAIL** | `ENOENT .../example.live.daemon.json` |
| `npm run smoke:stack`, `audit:full`, `mqtt:mosquitto:*` | **would fail** | Same missing `example.*` paths ([scripts/smoke-daemon-stack.ps1:116](../scripts/smoke-daemon-stack.ps1#L116), [scripts/local-mosquitto.ps1:49](../scripts/local-mosquitto.ps1#L49)) |
| Readiness check with the *real* config paths | 23 pass, 2 warn | Warns on missing CA cert and placeholder password (expected). It does **not** detect that `live.daemon.json` points the CAN adapter at a missing `example.can-adapter.json` |
| Fake broker + EMS + bridge daemons with the real config paths | **both run** | `/health` OK on both, and telemetry is published. With no node data the EMS fails startup and goes to `safe_shutdown`, which is the correct safe behaviour |
| C firmware host tests (CTest) and ARM build | **not run** | No toolchain here, and no CI has ever run them |

---

## 5. Objectives Scorecard: Claimed vs Verified

Status: ✅ met · 🟡 partial (software exists but is unproven or incomplete) · ❌ not met · ⚠️ the docs claim more than the code delivers

| Capability (from capability map / master plan) | Docs say | Verified reality | Status |
|---|---|---|---|
| Shared contracts, explicit 8-byte CAN codec (TS + C) | Complete | Present in TS and C, with round-trip tests in TS. Cross-language byte-equality is **not** tested | 🟡 |
| Startup sequencer (precharge, ordered admission, voltage window, balance) | Complete | Implemented and tested (2 tests). Runs only against simulated data | ✅ (software) |
| Equal-current dispatch | Complete | Implemented and exercised | ✅ |
| SoC- and temperature-weighted dispatch | Complete | Implemented, **zero tests** | 🟡 |
| Fault latching, dedupe, 256 cap | Complete | Implemented and tested | ✅ |
| Fault isolation and degraded mode | Complete | Implemented. Only 1 test touches `degraded` | 🟡 |
| Remote command validation (target, TTL, scopes, idempotency, sequence) | Complete | Implemented in both bridge and EMS | ✅ |
| Command **authentication** | "Secured" | Authorization is **self-asserted JSON** (role, scopes, tokenId) with no signature. `PolicyAuthorizer` only allow-lists strings. Security depends entirely on broker ACLs | ⚠️❌ |
| `clear_fault_latch` | Supported | Accepted commands are a **no-op** ([ems-controller.ts:275](../services/cluster-ems/src/ems-controller.ts#L275)) | ⚠️ |
| `isolate_node`, `maintenance_lockout`, `clear_fault` remote commands | Listed in overview docs | **Do not exist.** The real set is `force_charge`, `force_discharge`, `set_dispatch_mode`, `set_maintenance_mode`, `clear_fault_latch` | ⚠️ |
| Per-node command targeting | Fixed | Implemented and tested | ✅ |
| Hardware watchdog and fail-safe | Complete | Port exists, but the adapter writes a JSON heartbeat file. The kick happens *before* the cycle's work ([ems-controller.ts:95](../services/cluster-ems/src/ems-controller.ts#L95)), and the loop keeps scheduling after failures, so **persistent failure never trips the watchdog** | ⚠️❌ |
| Real CAN bus I/O on controller | "Adapter complete" | **Missing.** JSON file shim only. No SocketCAN, PCAN or slcan driver. Nothing produces `statuses.json` from a real bus | ❌ |
| Modbus inverter integration | "RTU or TCP, runtime complete" | **TCP only** (FC3/FC6/FC16 present, tested against a fake server). No RTU (serial). No real inverter profile | 🟡 |
| Site meter | Seam exists | `meteredSitePowerW` field only | 🟡 |
| Local HMI | Stub | Console or file output only | ❌ |
| Local event journal | Complete | JSONL file, works | ✅ |
| Telemetry store-and-forward | "In-memory" (overview) / durable (other docs) | **File-backed** with atomic writes (better than the overview says). But MQTT publish is **QoS 0, fire-and-forget** ([mqtt-client.ts:100-105](../services/utilitycore-bridge/src/mqtt-client.ts#L100-L105)), so the replay "ack" is a socket write, not a broker ack. Data loss on a half-open LTE link is likely | ⚠️🟡 |
| MQTT TLS | Supported | Server-auth TLS with a CA file. **No client cert/key (mTLS)**, which the plan requires | 🟡 |
| MQTT client robustness | n/a | **Hand-written MQTT 3.1.1 client.** Clean session, QoS 0 publish, reconnects lazily only on the next publish, no backoff, no LWT. A command subscription can go deaf between publishes | 🟡 |
| SCADA fanout | Seam complete | File write only. No Modbus TCP slave, no register map | ❌ |
| LTE modem observability | Must add | State-file / HTTP / command poll seam | 🟡 |
| Overlay node path | Partial | EMS-side normalization seam and tests only. **No vendor protocol code** | 🟡 |
| Native firmware: platform, CAN codec, FSM, contactor, ramp, command manager, OTA FSM, journal, boot control | Complete | Present and structurally sound in `node-firmware`. Host C tests exist but have **never run in CI** | 🟡 |
| Native firmware: HAL binding | "Outstanding" (overview) / done (audit) | BSP drivers **do** call the HAL (FDCAN, ADC, flash, I2C INA228, IWDG). Unproven on a board | 🟡 |
| Native node SoC / BMS data | Implied | **Hard-coded `soc_pct = 50`** ([cs_cluster_bridge_g474.c:112](../firmware/clusterstore-firmware/bsp/stm32g474/cs_cluster_bridge_g474.c#L112), [cs_native_node_runtime.c:38](../firmware/clusterstore-firmware/app/cs_native_node_runtime.c#L38)). No SoC estimator, no BMS or AFE link, no cell voltages | ❌ |
| Firmware convergence | "Fixed" | The images link `node-firmware`. `lib/cs_boot_control` and `lib/cs_journal` are now **dead duplicates** used only by tests. Duplication still exists | 🟡 |
| Dual-slot boot, CRC check | Complete | CRC32 verified before boot. No signature verification (`verify_image = NULL`, [boot/main.c:58](../firmware/clusterstore-firmware/boot/main.c#L58)) | 🟡 |
| OTA delivery pipeline | Not built | Not built | ❌ |
| Persistent EMS state across reboot | Outstanding | Not built. Maintenance mode, overrides, energy counters and remote sequence all reset on restart | ❌ |
| Commissioning workflow | Outstanding | Docs only | ❌ |
| CI | "Complete" | **Does not exist** | ⚠️❌ |
| HIL bench | Outstanding | A Python CAN bench script exists (`bsp/stm32g474/bench/can_bench.py`). No HIL | ❌ |
| UtilityCore asset model and dashboards | External | Not in repo | ❌ |

---

## 6. Exit-Criteria Scorecard

### 6.1 Pilot exit criteria

| # | Criterion | Status | What's missing |
|---|---|---|---|
| 1 | CAN protocol frozen and verified on hardware | ❌ | No controller CAN driver, no board run, no TS↔C byte-equality test |
| 2 | Modbus profile validated on target inverter | ❌ | No inverter chosen or profiled. No RTU |
| 3 | Startup equalization and contactor sequencing on hardware | 🟡 | Software done, hardware not |
| 4 | Safety supervisor and watchdog independent of software crashes | ❌ | File-based watchdog. Kick-before-work bug. No separate safety supervisor process |
| 5 | Durable telemetry and journal survive power cycles | 🟡 | File-backed with atomic rename (good). QoS 0 undermines it. No fsync. Unbounded buffer growth |
| 6 | Remote command path secured, auditable, rejection-journalled | 🟡 | Auditable and journalled: yes. Secured: no (forgeable authorization, no mTLS) |
| 7 | Commissioning and maintenance lockout exercised | ❌ | Maintenance mode exists. No commissioning flow |
| 8 | Alarm latch → acknowledge → clear lifecycle | 🟡 | Latch and auto-clear only. No operator ack. `clear_fault_latch` is a no-op |
| 9 | Local HMI for offline diagnostics | ❌ | Console or file only |
| 10 | HIL covers node fault, LTE drop, EMS crash, OTA rollback | ❌ | Simulated in JS tests only |

**Score: 0 met, 4 partial, 6 open.**

### 6.2 Commercial exit criteria

None of the 8 are met: signed OTA on 5+ sites, per-site config bundles, fleet monitoring, predictive analytics, multi-inverter profiles, field tooling, IEC 62443 baseline, and UtilityCore SLA workflows. This is expected at this stage.

---

## 7. Findings, Ranked

### Critical: blocks any credible pilot

| ID | Finding | Where | Fix |
|---|---|---|---|
| C1 | No real CAN I/O on the controller. The "live" adapter is a JSON-file shim, and nothing reads a real bus | [scripts/clusterstore-can-adapter.mjs](../scripts/clusterstore-can-adapter.mjs), [live.daemon.json](../services/cluster-ems/config/live.daemon.json) | Write a `socketcan` CanBusPort (Linux IPC) that uses the `contracts/can.ts` codec. Add a byte-equality test against `cluster_can_protocol.c` |
| C2 | Watchdog kicked before the cycle's work, and the daemon keeps cycling after errors. A persistent fault (for example a dead Modbus link) never stops the kick | [ems-controller.ts:95](../services/cluster-ems/src/ems-controller.ts#L95), [runtime.ts:1266-1280](../services/cluster-ems/src/runtime.ts#L1266-L1280) | Kick only *after* a fully successful cycle. Stop kicking after N consecutive failures. Bind to `/dev/watchdog` |
| C3 | Command authorization is unsigned and forgeable. Anyone who can publish to `.../cmd` can claim `role: operator` with any scope | [command-router.ts](../services/utilitycore-bridge/src/command-router.ts), [runtime.ts:412](../services/utilitycore-bridge/src/runtime.ts#L412) | Sign commands (JWT/ES256 or HMAC per site) and verify in the bridge. Add mTLS and broker ACLs per device |
| C4 | Native node SoC is hard-coded to 50%, with no BMS or AFE data path | [cs_cluster_bridge_g474.c:112](../firmware/clusterstore-firmware/bsp/stm32g474/cs_cluster_bridge_g474.c#L112) | Decide the node BMS interface (AFE IC or external BMS over CAN/UART). Implement SoC (coulomb counting via INA228 plus OCV correction) |

### High: breaks the developer workflow or makes claims untrue

| ID | Finding | Where | Fix |
|---|---|---|---|
| H1 | `start:*`, `check:live-readiness`, `smoke:stack`, `audit:full` and `mqtt:mosquitto:*` reference non-existent `example.*.json` files | [package.json:30-32](../package.json#L30-L32), both service `package.json` files, the two `.ps1` scripts, `live.daemon.json` (6 refs) | Rename the configs to `example.*.json` (matches the docs), or fix every reference |
| H2 | No CI, despite the commit message | `.github/` absent | Add a workflow: `npm ci` → `build` → `check` → `test` → overlay → C host tests (CMake + GCC on ubuntu) → ARM build |
| H3 | Fresh-install `npm test` fails (contracts resolve to `dist/`) | [packages/contracts/package.json](../packages/contracts/package.json) | Add a `pretest` build, or a `"development"`/`"source"` export condition pointing to `src/index.ts` |
| H4 | Exact Node pin plus `engine-strict` blocks install on Node 24 LTS | `.npmrc`, `package.json` engines | Use `"node": ">=24"` and drop `engine-strict`, or keep a Volta pin only |
| H5 | MQTT publish is QoS 0 and the "ack" is just `socket.write()`. Replay can silently lose data | [mqtt-client.ts:95-106](../services/utilitycore-bridge/src/mqtt-client.ts#L95-L106) | Switch to `mqtt.js` (QoS 1, persistent session, auto-reconnect with backoff, LWT, mTLS) and acknowledge the buffer on PUBACK |
| H6 | "Firmware binding" tests exercise a JS model, so C correctness is unverified | [tests/firmware-binding.test.mjs](../tests/firmware-binding.test.mjs) | Rename them honestly ("reference model"). Gate on CTest in CI |
| H7 | `sim:smoke` asserts nothing | [scripts/smoke-simulator.mjs](../scripts/smoke-simulator.mjs) | Add fault injection, command round-trip and a non-zero exit on unexpected state |

### Medium

| ID | Finding | Fix |
|---|---|---|
| M1 | `clear_fault_latch` acknowledges "completed" but does nothing | Implement it: clear the latched incident(s), and send the node a latch-clear |
| M2 | `force_charge`/`force_discharge` permanently switch `dispatchStrategy` to `equal_current` ([ems-controller.ts:290](../services/cluster-ems/src/ems-controller.ts#L290)), and the switch survives expiry | Use equal-current for the override only, and leave the configured strategy alone |
| M3 | EMS state is not persisted (maintenance flag, override, energy counters, last remote sequence) | Persist a small state file each cycle and restore it on boot |
| M4 | No client cert (mTLS) support in MQTT TLS config | Add `certPath`/`keyPath` (comes free with mqtt.js) |
| M5 | Telemetry buffer has no size or age cap, and rewrites the whole file per message | Cap it (for example 7 days or N MB), use append-only segments, drop oldest with an alert |
| M6 | Readiness checker doesn't validate adapter argument paths | Resolve and stat the `--config` args inside `command` adapters |
| M7 | Duplicate firmware implementations (`lib/cs_*` vs `node-firmware/cluster_*`) | Delete `lib/cs_boot_control` and `lib/cs_journal`, or port their tests and remove them |
| M8 | SoC- and temperature-weighted dispatch and degraded mode are untested | Add unit tests for the allocator: weights, caps, remainder distribution |
| M9 | Modbus RTU is missing although the docs and hardware assumptions call for it | Add a serial transport (most residential inverters, Growatt and Deye, are RTU) |
| M10 | Bootloader verifies CRC only, with no signature | Add an Ed25519/ECDSA signature check via the `verify_image` hook before OTA ships |

### Low / housekeeping

- `docs/zzzz.md` (2,711 lines) is a pasted chat transcript from another machine. Remove it from `docs/`.
- `clusterStore.md` and `docs/project-overview.md` are byte-identical copies.
- Commit `ca306b1` "Refactor code structure…" actually contains logic changes across 8 source files plus 5,000 lines of docs. Future commits should describe behaviour changes accurately.
- `.vscode/` is untracked. Either commit shared settings or add it to `.gitignore`.
- `.gitignore` line `.claude/ ` has a trailing space, which can make it not match.

---

## 8. Documentation Drift

23 documents, about 9,000 lines, with at least 6 overlapping "overview/audit/plan" documents that contradict each other. Specific contradictions:

| Topic | Doc says | Code says |
|---|---|---|
| CI | Exists, runs on every push | No workflow file |
| Telemetry buffer | "In-memory only" (overview) | File-backed, atomic |
| MQTT topics | `cluster/{siteId}/telemetry` | `cluster/{siteId}/{clusterId}/telemetry` |
| Remote commands | `isolate_node`, `maintenance_lockout`, `clear_fault` | `set_dispatch_mode`, `set_maintenance_mode`, `clear_fault_latch` |
| HAL binding | "Outstanding" (overview §9.2) | BSP drivers exist |
| Master plan "Medium findings" | "No simulator, no CI test gate" | Simulator exists. CI still absent |
| Verified commands (README) | All pass | At least 5 of 12 fail on a clean clone (`audit:full`, `test`, `smoke:stack`, `check:live-readiness`, `mqtt:mosquitto:check`), and the 2 firmware commands need a toolchain that isn't documented as a prerequisite |
| Startup sequencer | "6 phases" | 7 states (`discover_nodes` … `ready`/`failed`) |
| Test count | "17 passing" in some docs, "21" in others | 17 + 4 + 3 (the last 3 are a JS model) |

**Recommendation:** collapse the docs to five living documents and archive the rest under `docs/archive/`:

1. `README.md`: what it is and quick start (only commands verified by CI)
2. `docs/architecture.md`: system, contracts, flows
3. `docs/status.md`: **single** source of truth for implemented vs open, regenerated each milestone (this analysis can seed it)
4. `docs/roadmap.md`: the plan in §11
5. `docs/operations-runbook.md`: deploy, commission, operate

---

## 9. Layer-by-Layer State

### 9.1 Contracts: good
Clean split between wire payloads (`can.ts`) and runtime models (`types.ts`). Versioned MQTT envelope (`schemaVersion 1.0.0`). Gaps: no JSON-schema validation at the MQTT boundary (payloads are only cast), no TS↔C golden-vector test, and no time-sync or monotonic event-ordering fields (capability map: "Must add").

### 9.2 Cluster EMS: solid core, adapters are placeholders
Strong: the startup sequencer, fault manager, allocator, layered command validation, and a daemon with health, snapshot, diagnostics, run-cycle and commands endpoints. Weak: every hardware-facing adapter is a file or command shim except Modbus TCP. The watchdog logic is unsafe (C2). No persistence (M3). Some no-op command branches (M1, M2). `runtime.ts` is 1,500 lines mixing config loading, eight adapter types and the HTTP server, and should be split. The HTTP API has no auth; it is bound to 127.0.0.1, which is acceptable only while that holds.

### 9.3 UtilityCore Bridge: logic good, transport weak
Strong: the command-router validation, file-backed idempotency ledger, ack lifecycle, replay ordering, and the guard that blocks `allow-all` with TLS or credentials. Weak: the hand-written MQTT client (H5), forgeable authorization (C3), no mTLS (M4), and an unbounded buffer (M5). The default dev config uses `allow-all` (fine for local use only).

### 9.4 Native firmware: good skeleton, not yet a battery node
Strong: a clean platform vtable, explicit CAN codec, command freshness and supervision timeout (`supervision_timeout_100ms`, max 25.5 s), contactor precharge and weld detection, current ramp, OTA FSM, redundant persistent metadata, CRC-checked dual-slot boot, and STM32 HAL drivers. The flash map fits the G474RE's 512 KB (32 K boot + 8 K BCB + 24 K journal + 2×192 K slots). Weak: no SoC or BMS (C4), duplicate libs (M7), C tests never run in CI (H6), no signature check (M10), and never flashed to a board.

### 9.5 Tests and tooling: good coverage of happy paths, gaps in rigor
The 17 integration tests are meaningful, including real TCP fakes for MQTT and Modbus. Missing: allocator unit tests, failure-mode tests for persistent faults, C tests in CI, an assertive smoke test, and any hardware-in-the-loop testing.

---

## 10. Where We Were Headed, Where We Are, What Must Change

**Where we were headed (the intent):** contracts first, then a runnable software stack, then hardware binding, then pilot, then fleet. Run the overlay path in parallel because it reaches revenue sooner.

**Where we actually are:** steps 1 and 2 are done well. Recent effort went into documenting readiness and writing many overlapping audit documents. That is why the docs claim more than the code delivers. The hardware boundary (CAN, watchdog, inverter, BMS data) is where the project has stalled, and it is the critical path.

**What needs to change:**

1. **Stop writing audit documents and repair the baseline first.** Every claim should be backed by a CI job. If CI doesn't run it, it isn't "verified".
2. **Commit to one first deployment target.** The plan hedges across four vendors, two node modes and RTU/TCP. Choose **one overlay vendor plus one inverter** for the first pilot (see the decisions in §12). The native PowerHive node continues on a separate, slower track.
3. **Fix the safety-critical logic now, while it's cheap:** watchdog semantics (C2), command signing (C3), QoS 1 transport (H5).
4. **Replace the hand-written MQTT client with `mqtt.js`.** This is a large risk reduction for very little code.
5. **Split safety from economics on the controller.** Run a small, separate safety supervisor (or rely on node-side supervision plus the real hardware watchdog) so that EMS dispatch bugs cannot defeat protection. The master plan asks for this, and it is not yet designed.
6. **Shrink the docs to five living documents** (§8).

---

## 11. Guide to the Target State

Each stage has concrete deliverables and a "done when" test. Durations assume one or two engineers and are indicative.

### Stage 0: Repair and honest baseline (≈ 1 week, software only)

| # | Task | Files |
|---|---|---|
| 0.1 | Rename configs to `example.*.json`, or fix all references (H1). Then run `smoke:stack` and `check:live-readiness` | `services/*/config/`, `package.json`, `scripts/*.ps1`, `live.daemon.json` |
| 0.2 | Relax the engine pin (H4). Make `npm test` self-sufficient (H3) | `.npmrc`, `package.json`, `packages/contracts/package.json` |
| 0.3 | Add GitHub Actions: Node job (ci, build, check, test, overlay, smoke). Ubuntu C job (CMake + GCC host CTest). ARM job (arm-none-eabi build, upload ELF/BIN artifacts) (H2, H6) | `.github/workflows/ci.yml` |
| 0.4 | Fix watchdog semantics: kick only after success, stop after N failures, and add a test for "persistent fault ⇒ no kick" (C2) | `ems-controller.ts`, `runtime.ts`, `tests/all.test.mjs` |
| 0.5 | Fix `clear_fault_latch` (M1) and the override strategy leak (M2). Add allocator unit tests (M8) | `ems-controller.ts`, `dispatch.ts`, tests |
| 0.6 | Make `sim:smoke` assert, with a fault and a command round-trip (H7) | `scripts/smoke-simulator.mjs` |
| 0.7 | Delete the dead `lib/cs_boot_control` and `lib/cs_journal` (M7). Rename the JS "firmware-binding" test to "reference-model" | `firmware/clusterstore-firmware/` |
| 0.8 | Docs consolidation (§8). Move `zzzz.md`, duplicates and dated audits into `docs/archive/` | `docs/` |

**Done when:** a fresh clone runs `npm ci && npm run audit:full` (the parts that need no hardware) green in CI, and `README` lists only commands that CI runs.

### Stage 1: Transport and security hardening (≈ 2 weeks, software only)

| # | Task |
|---|---|
| 1.1 | Replace `mqtt-client.ts` with `mqtt.js`: QoS 1 telemetry and commands, persistent session (`clean: false`), reconnect with backoff, LWT `.../status = offline`, mTLS (`cert`/`key`/`ca`). Acknowledge buffer entries on PUBACK |
| 1.2 | Signed commands: UtilityCore signs `RemoteCommand` (JWS ES256), and the bridge verifies against a pinned public key per site. Reject unsigned commands unless `allow-all` is set in dev |
| 1.3 | Validate the JSON schema at the MQTT boundary (zod or ajv) for commands, and at the EMS HTTP boundary |
| 1.4 | Bound the telemetry buffer (size and age caps, segmented files, `fsync` on write) |
| 1.5 | Persist EMS state (maintenance, override, counters, last sequence) and restore it on boot. Add a reboot-recovery test |
| 1.6 | Secret injection from the environment or a file only. Document a Mosquitto ACL template per device identity |

**Done when:** the bridge survives a 1-hour broker outage plus a kill -9 mid-replay with zero telemetry loss in a test, and a forged command is rejected.

### Stage 2: Real controller I/O (≈ 3–4 weeks, needs a Linux IPC and a USB-CAN adapter)

| # | Task |
|---|---|
| 2.1 | Choose the controller platform (Linux DIN-rail IPC with SocketCAN). Package EMS and bridge as systemd services with restart policies |
| 2.2 | Implement `SocketCanBusPort`, using the `contracts/can.ts` codec. Add golden-vector tests shared by the TS and C codecs (same hex frames asserted in both) |
| 2.3 | Implement `LinuxWatchdogPort` (`/dev/watchdog`, magic close disabled) |
| 2.4 | Add a Modbus RTU transport (serial) beside TCP |
| 2.5 | Fix the readiness checker to validate adapter arg paths (M6) and probe the CAN interface and watchdog device |
| 2.6 | Minimal local HMI: a read-only web page served by the EMS on the LAN (snapshot, alarms, maintenance toggle with a PIN) |

**Done when:** the EMS on the IPC talks to a USB-CAN loopback or a NUCLEO running `cs_can_bench_g474`, frames decode identically on both sides, and killing the EMS reboots the IPC through the hardware watchdog.

### Stage 3A: Overlay pilot path (≈ 4–6 weeks, needs one real BESS and one inverter). **Recommended first pilot**

| # | Task |
|---|---|
| 3A.1 | Choose **one** vendor (Pylontech over CAN-BMS is the simplest well-documented protocol; Victron if the site uses Venus OS / Modbus TCP) |
| 3A.2 | Implement the vendor adapter behind the existing `bms-adapter` seam: protocol decode, limits (CVL/CCL/DCL), alarms → `FaultCode` |
| 3A.3 | Profile the pilot inverter's Modbus map (register-by-register on site), with a fixture-based replay test |
| 3A.4 | Record real traffic captures and add them as replay tests |
| 3A.5 | Commissioning CLI: discover nodes → name/address → verify limits → test contactors/precharge → acceptance report (JSON + PDF) |
| 3A.6 | Alarm lifecycle: operator acknowledge via MQTT command → `acknowledged` state → auto-clear → `cleared` |

**Done when:** at least one third-party BESS participates in the EMS with no per-site code changes, and the deployment guide runs end-to-end with real values.

### Stage 3B: Native node path (parallel, ≈ 8–12 weeks, needs NUCLEO-G474RE, then PowerHive board)

| # | Task |
|---|---|
| 3B.1 | Bring up the NUCLEO: flash the bootloader and slot A over SWD, run the CAN bench, verify IWDG reset and slot rollback (trial exhaustion) |
| 3B.2 | **Decide the node BMS architecture** (AFE such as BQ76952 on-board vs external BMS over CAN/UART). Implement cell voltages, temperatures and SoC (INA228 coulomb counting plus OCV recalibration). Remove `default_soc_pct` |
| 3B.3 | Contactor/precharge HIL: relay board plus load to prove weld detection and supervision-timeout → standalone-safe |
| 3B.4 | Journal power-cut test (pull power mid-write × 1,000 cycles) |
| 3B.5 | Signed images: Ed25519 verify via the `verify_image` hook, with a signing key held off-repo |

**Done when:** the code proven by host CTest is the code on the board, and the four HIL failure modes (node fault, supervision loss, EMS crash, OTA rollback) pass on the bench.

### Stage 4: Pilot (≈ 4 weeks on site)

Satisfy the 10 pilot exit criteria (§6.1). Run a supervised pilot: 2 weeks attended, then 4 weeks unattended with LTE. Daily journal export, and a weekly review of incidents and power reconciliation against the site meter.

### Stage 5: Commercial and fleet

OTA delivery pipeline (signed, staged rollout, auto-rollback), per-site config bundles, UtilityCore asset model and dashboards, multi-inverter profiles (SMA, Sungrow, Deye), field-service tooling, an IEC 62443 gap assessment, then the differentiation items (tariff-aware policy, degradation analytics, VPP).

### Critical path

```
Stage 0 ─► Stage 1 ─► Stage 2 ─► Stage 3A ─► Stage 4 (pilot) ─► Stage 5
                         └──────► Stage 3B (native, parallel) ─┘
```

---

## 12. Decisions Needed From the Project Owner

These block Stage 2 and later. The repo cannot decide them.

1. **First pilot vendor and inverter** (for example Pylontech + Deye, or Victron end to end).
2. **Controller hardware** (exact IPC model, CAN interface, LTE modem).
3. **Native node BMS approach** (on-board AFE vs external BMS).
4. **UtilityCore contract:** who owns command signing keys, broker hosting and ACLs, and topic and schema approval.
5. **Whether to adopt `mqtt.js`** (recommended) or keep the custom client.
6. **Keep or drop STM32Cube** (the existing audit recommends keeping it until board bring-up; I agree).

---

## 13. Appendix: How to Run Today (until Stage 0 is done)

```bash
npm ci --engine-strict=false          # until the engine pin is relaxed
npm run build                         # required before tests (contracts dist)
npm run check && npm test             # 17/17
npm run test:overlay-adapter          # 4/4

# Daemons: use the real config names (the npm scripts point at missing example.* files)
node scripts/fake-mqtt-broker-cli.mjs --port 1883 &
node services/cluster-ems/dist/services/cluster-ems/src/daemon.js --config services/cluster-ems/config/daemon.json &
node services/utilitycore-bridge/dist/services/utilitycore-bridge/src/daemon.js --config services/utilitycore-bridge/config/daemon.json &
curl http://127.0.0.1:8081/health ; curl http://127.0.0.1:8081/snapshot ; curl http://127.0.0.1:8082/health

# Live-config structure check with real paths
node scripts/live-readiness-check.mjs --ems services/cluster-ems/config/live.daemon.json --bridge services/utilitycore-bridge/config/secure.daemon.json
```

Without seeded node status files, the EMS will fail startup equalization after its timeout and enter `safe_shutdown`. That is the correct behaviour. `scripts/smoke-daemon-stack.ps1` seeds those files once H1 is fixed.
