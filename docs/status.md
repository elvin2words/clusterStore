# ClusterStore — project status (authoritative)

This file is the only status record. Other documents describe designs and decisions. If one of them disagrees with this file, this file is right. `docs/archive/` holds superseded plans and audits for history only.

Last updated: 2026-12-22, branch `feat/clusterstore-observe`.

## Maturity labels

Each capability has exactly one label. No summary may promote a capability without the evidence the label requires.

| Label | Meaning |
|---|---|
| designed | Written down; no code |
| implemented | Code exists; not covered by an automated test |
| simulated | Exercised against simulated equipment or data only |
| host-tested | Automated tests pass on a development host (Node or C host build) |
| hardware-verified | Exercised on the real target hardware or device, with a recorded result |
| pilot-verified | Ran on a real customer site with a recorded result |

**Nothing in this repository is hardware-verified or pilot-verified.**

## Product direction

The first product is **ClusterStore Observe**: a read-only retrofit that can **prove** capacity from real outages, **predict** autonomy with intervals and **advise** in shadow mode. Demand is unproven. The plan optimises for a convincing demo and a cheap pilot. Deferred work is in [later.md](later.md).

## Milestones

| Milestone | State | Evidence |
|---|---|---|
| M0 Establish the truth | Done (CI green since 2026-12-22) | See §M0 |
| M1 Capability-aware assets | Done | See §M1 |
| M2 ClusterStore Observe runtime | Done (host-tested; no hardware) | See §M2 |
| M3 Outage intelligence | Done (simulated only; no real battery data) | See §M3 |
| M4 Battery Proof | Done (simulated data; software key) | See §M4 |

### M0 — evidence (2026-12-22)

- Fresh clone of the branch: `npm ci`, `npm run check`, `npm test` (31/31), `test:reference-model` (3/3), `test:overlay-adapter`, `sim:smoke` (asserting), `build`, and `check:live-readiness` (23 pass, 2 warn, 0 fail) all pass.
- Firmware host CTest: 5/5 suites pass. Built locally with zig cc, CMake and Ninja in a scratch directory.
- CI workflow is defined ([.github/workflows/ci.yml](../.github/workflows/ci.yml)) with Node, firmware-host and firmware-arm jobs. **First run: green on 2026-12-22 at commit 06f3bff** ([run 51108982954](https://github.com/elvin2words/clusterStore/actions/runs/51108982954)). The Node job had 71 PASS lines (64 suite + 3 reference-model + 4 overlay-adapter), plus sim:smoke, the Observe demo and live-readiness (23 pass, 3 warn). Firmware host CTest passed 5/5. The ARM images built and were uploaded as an artifact.
- ADRs: [0001 power topology](adr/0001-power-topology.md), [0002 build vs OpenEMS](adr/0002-build-vs-openems.md).

### M1 — evidence (2026-12-22)

- `packages/contracts/src/capabilities.ts` defines the profile. Each asset declares its kind, topology, control authority (`observable < advisory < switchable < dispatchable`), its signals (unit, sample period, source measured / device-reported / estimated / configured, confidence, optional accuracy), its limits and its validation basis.
- Physics rules are enforced at load: a `dc_parallel_member` cannot be dispatchable, a `measurement_point` and an `unknown` kind are observable only, and dispatchable needs a validation basis. An invalid profile stops the EMS from starting.
- Undeclared assets resolve to `observable`. The EMS never sends them a command and never isolates them; the gap is journalled.
- Switchable assets get contactor commands with zeroed per-node current. Site-level power still goes to the inverter. The EMS rejects per-node `force_*` and SoC/temperature-weighted strategies that no asset can execute.
- `npm test`: 37/37, including 6 capability tests. Example configs declare the native nodes as `dc_parallel_member` / `switchable` with validation basis `none`, and live-readiness warns about that.
- Behaviour that changed: per-node setpoints to non-dispatchable nodes (physically invalid, ADR 0001), and commands to undeclared nodes (an unsafe default). Test fixtures declare *simulated* converter-interfaced nodes, so allocator tests stay meaningful.

### M2 — evidence (2026-12-22)

- `services/observe` is a new workspace: a read-only runtime profile, sources, a crash-safe log, an uplink and the local page. `npm test` now runs `tests/all.test.mjs` (37) and `tests/observe.test.mjs` (15): 52/52 pass, exit 0, on two consecutive runs.
- **No command path, enforced in structure:**
  - The config validator rejects `remoteCommands`, `commands`, `authorizer`, `commandLedger`, `emsApi`, `dispatch` and `setpoints`.
  - The only MQTT subscription is the ingest-ack topic; a test asserts no subscriber exists on any command topic.
  - The HTTP API is GET-only (POST, PUT, PATCH and DELETE return 405).
  - A method audit finds no write, send, set, command, isolate, force, dispatch or transmit method on any source, client or decoder.
- **Modbus:** `ReadOnlyModbusTcpClient` reuses the EMS transport and whitelists function codes 0x03 and 0x04. A test against the fake server shows only 0x03 and 0x04 ever reach the wire, and that 0x06 and 0x10 are refused before sending.
- **Listen-only interfaces (designed and host-tested, no hardware driver):**
  - CAN: `ListenOnlyCanInterface` has no send method. A test fixture offering `send()` is never called.
  - Modbus RTU: `ModbusRtuPassiveDecoder` reconstructs the existing master's reads by frame structure and CRC (CRC16 check value 0x4B37). Writes and noise are skipped. The RTU source mode must be `passive-tap`; anything else is refused (single-master bus).
- **Log:**
  - Segmented JSONL, each line CRC32-checked, fsync on every append.
  - A torn or corrupt tail is truncated on open, and sequence numbers are never reused.
  - Bounded by `maxTotalBytes`. Every eviction is recorded with the count of unacknowledged records and running totals that survive restarts.
  - Gap markers cover a source error, a late sample and the observer being offline.
- **Process kill:** a child process appends until killed with SIGKILL, over 3 rounds. Every append the child had acknowledged was present after reopen.
- **Uplink:**
  - mqtt.js QoS 1, event id `<deviceId>:<seq>`.
  - The cursor advances only on the application-level ingest ack `{ackedThroughSeq}`, which `ReferenceIngestReceiver` publishes only after persisting. A broker PUBACK is explicitly not treated as delivery.
  - Backpressure through `maxInFlight`; a resend follows an ack timeout.
- **Delivery tests:**
  - Broker outage: records keep logging and every seq is accounted for after the broker returns; the cursor is durable.
  - Duplicate delivery: lost acks cause resends, and the receiver stores each record once.
  - Forged ack: an ack beyond the device's own head is capped at that head.
- **Offline page:** `/` is self-contained (no external assets). It shows power flow, outage state, hours remaining (or "insufficient evidence"), data quality and alarms, and carries a SIMULATED banner.
- **mTLS and TLS:** the client certificate and key are configured through mqtt.js, but **not tested against a TLS broker**.

### M3 — evidence (2026-12-22)

- **Code:**
  - `services/observe/src/intelligence/` holds `capacity.ts` (window assessment) and `outage-analyzer.ts` (the stateful analyzer, wired into the runtime when the config has a `battery` profile).
  - The simulator is in `src/sim/` and the acceptance harness in `src/validation/`.
  - A test fails if the simulator imports estimator code, if the estimator imports simulator or truth code, or if the public index exports either.
- **Method (transparent physics, no ML):**
  - Capacity is the coulomb count of measured pack current between two physical anchors, divided by the SoC span between them.
  - A **full** anchor is a CV charge tail: V ≥ 3.45 V/cell while |I| ≤ 0.07C, just after charging. An **empty** anchor is the loaded low-voltage cutoff: V ≤ 3.0 V/cell under load, then the load drops.
  - Declared sensor gain and offset errors and gap interpolation are propagated by Monte Carlo. The endpoint SoC span is drawn uniformly over its feasible range.
  - A discharge that does not reach empty gives only a **lower bound**, reported only if ≥ 50% of nameplate was delivered. Anything else returns `insufficient_evidence` with reason codes.
  - BMS-reported SoC is never read. A test sets it to 100% throughout and shows the results are identical.
- **Acceptance:** `npm test` (`tests/observe-intelligence.test.mjs`), 216 seeded SIMULATED runs over 9 scenarios:

  | Scenario | Expected | Runs | Pass | Covered |
  |---|---|---|---|---|
  | full_to_empty | estimate | 24 | 24 | 24/24 |
  | full_to_empty_cold (3–10 °C) | estimate | 24 | 23 | 23/24 |
  | full_to_empty_gaps (3–8 dropouts) | estimate | 24 | 24 | 24/24 |
  | full_to_empty_pv (PV during outage) | estimate | 24 | 24 | 24/24 |
  | full_to_empty_long_rest (6–14 h) | estimate | 24 | 24 | 24/24 |
  | deep_partial (stops at 55–65%) | lower bound | 24 | 24 | no bound above truth |
  | partial_to_partial | refuse | 24 | 24 | — |
  | heavy_missing_data (20–60 min hole) | refuse | 24 | 24 | — |
  | stuck_current_sensor (45–90 min frozen) | refuse | 24 | 24 | — |

  - Nominal 90% intervals covered truth in **119/120 = 99.2%** of estimates; the target was ≥ 85%. Invalid tests were given 0 estimates and 0 bounds.
  - The miss was a cold run, with truth just below p05.
- **Honest reading:**
  - The intervals are **conservative**: 99% coverage at a nominal 90%, a median half-width of about 4.7%, and a median p50 that is about **2% high** (up to 6%). The p50 bias comes from the endpoint-SoC prior.
  - Calibration is therefore not demonstrated, only safety against overclaiming.
  - The first version, which treated the two endpoint errors as independent, reached 85% and sat at the optimistic edge. That was changed for a stated physical reason, not tuned per scenario.
- **Autonomy:**
  - Forecasts are made at outage start and hourly. The capacity used is the latest measured estimate, otherwise a nameplate prior of 60–100% bounded below by proven charge.
  - Current drain comes from measured discharge current during an outage, otherwise from critical-load power through an assumed inverter efficiency of 0.88–0.97.
  - Load uncertainty comes from the spread of hourly loads over the last 24 h.
  - Each forecast is scored when the outage ends: covered or missed against exhaustion time, or censored if the grid returned first.
  - Simulated second outages: 68/68 scored forecasts covered, median |p50 error| 5.2%. That is again conservative.
- **Shadow recommendations** (logged, never actioned; there is no command path), each with a recorded outcome:
  - `shed_noncritical_load` when p50 is under 2 h;
  - `full_charge_for_capacity_test` when there is no recent full-charge reference;
  - `inspect_low_capacity` when the p95 capacity is under 80% of nameplate.
- All conclusions are appended to the evidence log as `intelligence.*` event records, ready for M4 signing. The page shows hours remaining, measured capacity and the shadow advice.
- **Not proven:**
  - Everything here is simulated. The simulator and the estimator are separate code, but **the same author wrote both from the same general LFP knowledge**, so shared misconceptions would not be caught. Real-pack data is the only real test.
  - The endpoint-SoC priors (full 97–100%, empty 0–5%) are generic engineering assumptions; they must be confirmed for the pilot pack.
  - The intervals assume the sensor meets its declared accuracy. A misdeclared or uncalibrated sensor will produce confident, wrong intervals.
  - Stuck-sensor detection uses 60 identical readings; a coarse-resolution BMS on a constant load could trigger it falsely, which errs towards refusing.
  - PV during an outage is not modelled in the forecast drain.

### M4 — evidence (2026-12-22)

- **Sealing at record time:**
  - Every log record carries `seal = {alg, keyId, prev, hash, sig}`.
  - `hash = sha256(canonical({schema, deviceId, prev, record}))`, and the signature is Ed25519 over the hash.
  - The seal is in the **same CRC-checked, fsync'd line** as the record, so a crash cannot separate them.
  - The chain continues across reopen and torn-tail truncation (tested).
- **Device key:**
  - Created by `npm run keygen:observe`, mode 0600, never overwritten.
  - The runtime and keygen **refuse a key path inside any git work tree** (tested). `*.key.pem` and `demo-output/` are gitignored.
- **Anchor:** `ReferenceIngestReceiver.anchor()` returns the newest contiguously stored sealed record `(seq, hash)` held off-device. A bundle that ends before it is reported as `truncated_before_anchor`; a different hash at that seq is `anchor_hash_mismatch`.
- **Offline verifier** (`npm run verify:observe`; `proof/bundle.ts`) runs three checks:
  1. **Chain:** each record's hash, link, sequence and signature against an *independently supplied* public key, plus the anchor.
  2. **Report:** rebuilding the report from the records must give exactly the report shipped.
  3. **Analysis:** re-running the estimator over the sealed raw measurements must reproduce every sealed capacity result. It mirrors process restarts; this is tested.

  Without a key or anchor it still runs but warns that it proves only self-consistency.
- **Tamper tests** (`tests/observe-proof.test.mjs`, and again in the demo), each detected:

  | Tampering | Detected as |
  |---|---|
  | Edited measurement | `hash_mismatch` |
  | Removed record | `chain_break`, `sequence_gap` |
  | Reordered records | `chain_break`, `sequence_not_increasing` |
  | Edited report | `report_mismatch` |
  | Truncated tail | `truncated_before_anchor` |
  | Wrong public key | `bad_signature`, `unknown_key` |
  | Inflated measurements re-signed with another key | `bad_signature`, `anchor_hash_mismatch` |
- **Report** (`proof/report.ts`):
  - A static, self-contained page for a non-engineer. It shows measured energy and capacity with a 90% range, test conditions, trend, outages (forecast against actual), evidence gaps in plain words, the shadow advice and its outcomes, and the limitations.
  - Every claim names the sealed record it rests on. SIMULATED is shown in a banner and in the first limitation.
  - The limitations state: "A valid signature shows that these records were not altered after this device recorded them. It does not prove that the sensors were accurate, and it does not guarantee the battery's future life."
- **`npm run demo:observe`** (exit 0 on 2026-12-22, about 8 s on Windows):
  - Replays a SIMULATED 51.2 V / 200 Ah site at 88% health through 3 outages, using the real runtime and a loopback uplink to the reference receiver.
  - Results:
    - Outage 1: forecast on the nameplate prior, 5.3–9.4 h, actual 8.5 h. Capacity 178.4 Ah (170.6–186.5).
    - Outage 2: grid returned after 2.5 h. The forecast was censored and consistent, and capacity was refused (too shallow).
    - Outage 3: forecast on the measured capacity, 6.6–11.2 h, actual 8.3 h. Capacity 178.0 Ah (170.0–186.3). The simulator truth was 174.9 Ah.
  - 18/18 uncensored forecasts fell within range.
  - The bundle verifies, and all 7 tampering cases are detected. CI runs the demo as a step; it passed in the first CI run.
- **Performance fixes found by profiling the demo** (50 s → 8 s):
  - `SampleLog.read` decoded every line before `fromSeq`; it now skips by position, falling back to a scan, and serves recent records from memory.
  - `AckCursor` did one fsync'd write per ack; writes now coalesce. That means fewer fsyncs and less flash wear, and the cursor still reports only persisted values.
- **Not proven:**
  - **The key is a file on the device.** Anyone with root on the device can sign false records; a secure element or TPM is needed for a real pilot.
  - Records after the latest anchor can be withheld undetected.
  - The real UtilityCore ingest and anchor store do not exist; the reference receiver stands in for them.
  - The analyzer's state (the last full-charge reference) is not persisted. After a restart, capacity and autonomy need a new full charge.
  - The report has not been read by a real non-engineer.

## Capability register

### Controller stack (pre-Observe; kept, active control deferred)

| Capability | Label | Notes |
|---|---|---|
| EMS control loop, startup sequencer, fault incidents | host-tested | |
| Watchdog: kick only after a healthy cycle; latch after 3 control-logic failures | host-tested | |
| External equipment faults (inverter / node-bus link loss) → safe state, keep kicking, no reboot loop | host-tested | Startup re-runs automatically when links return |
| Hung cycle → no kick; overlapping cycle refused (409) | host-tested | |
| `clear_fault_latch`: only a failed-startup latch, authorised role, audited; no-op rejected | host-tested | |
| `acknowledge_alarm` (ack ≠ clear) | host-tested | |
| Per-node current dispatch (equal / SoC / temperature weighted) | host-tested (simulated dispatchable assets only) | Sent only to `dispatchable` assets; native nodes are `switchable` (ADR 0001) |
| Capability-aware asset model and enforcement | host-tested | Unknown → observable |
| Site-level inverter setpoint via Modbus TCP | host-tested against a fake Modbus server | Vendor register maps are not validated |
| CAN node bus | simulated | JSON file/command shim only, no SocketCAN driver |
| Modbus RTU | designed | TCP only |
| Bridge: signed commands (Ed25519), validate before the idempotency ledger | host-tested | |
| MQTT client (mqtt.js 5.18.1; QoS1, LWT, mTLS config, backoff) | host-tested against a fake broker | TLS/mTLS path untested; inbound PUBACK on receipt (app-level ack is authoritative) |
| Telemetry buffer | host-tested | Unbounded JSON file; replaced in M2 |
| EMS state persistence across restart | designed | Not implemented |
| Energy counters | implemented | Integrate over the configured interval, not the measured elapsed time; fixed in Observe |

### ClusterStore Observe

| Capability | Label | Notes |
|---|---|---|
| Read-only runtime profile (no command path) | host-tested | |
| Modbus TCP read-only source | host-tested against a fake server | **No vendor register map validated**; maps carry a `registerMapProvenance` |
| Recorded-data replay source | host-tested | |
| Listen-only CAN source | designed + host-tested decoder | No driver; listen-only controller mode must be confirmed per adapter |
| Modbus RTU passive tap | designed + host-tested decoder | No serial driver; only registers the existing master polls are visible |
| Crash-safe bounded log, gap markers | host-tested (incl. SIGKILL) | Power-loss behaviour on target storage (SD/eMMC) not tested |
| Uplink with application-level ingest ack | host-tested | UtilityCore ingest service does not exist yet; reference receiver only |
| Local offline page | host-tested (served, content checked) | Not usability-tested with an operator |
| Outage detection, charge/discharge segmentation | simulated + host-tested | Outage = `grid_available` false; needs a trustworthy grid signal on site |
| Capacity from outage discharges (estimate / lower bound / refuse) | simulated (216 runs) | Not validated on a real pack |
| Autonomy forecast with interval and scoring | simulated | Conservative; not validated on a real site |
| Shadow recommendations with outcomes | simulated | Advisory text only, never actioned |
| Sealed evidence records (hash chain + Ed25519, same line as record) | host-tested | Software key file; no secure element |
| Off-device anchor and truncation detection | host-tested (reference receiver) | Real UtilityCore anchor store not built |
| Offline verifier (chain, report rebuild, analysis re-run) | host-tested | |
| One-page health report | host-tested (content checked) | Not reviewed by a real owner, insurer or lender |
| `npm run demo:observe` | simulated, passes locally and in CI | |

### Firmware (STM32G474 native node)

| Capability | Label | Notes |
|---|---|---|
| Node state machine, contactor and precharge sequencing | host-tested (C) | |
| Dual-slot boot control, persistent state, event journal, CRC32 | host-tested (C) | Duplicate libs removed; one implementation |
| ARM images (bench, native node, bootloader) | implemented | Built by `build-g474-hal.ps1` and by the CI `firmware-arm` job (green); no board bring-up evidence |
| SoC estimation | **absent** | `default_soc_pct = 50` constant |
| Current regulation | **absent in hardware** | Contactors only (ADR 0001) |
| Firmware signature verification | designed | Needs a vetted crypto library |

## Open questions for the owner

1. Native node and PowerHive hardware: is there a schematic or BOM? Contactor vs MOSFET, shunt rating, and whether a DC-DC stage exists. (ADR 0001 §6.)
2. Pilot site equipment: inverter, battery and BMS models, coupling, and what monitoring is already attached.

## Known wrong or weak assumptions

- **Wrong:** "software dispatch implies physical dispatch" (ADR 0001).
- **Wrong:** "zero runtime dependencies justifies a hand-written MQTT client". Replaced by mqtt.js in M2.
- **Wrong (found in M4):** the uplink spread `{...defaults, ...options}`, so an explicit `undefined` (no `uplink` config section) set `maxInFlight` to `undefined` and nothing was ever sent. A permissive `read()` hid it. Fixed with per-field defaults; `read()` now rejects a bad limit.
- **Wrong (found in PR review, 2026-12-22):** three Observe bugs, each now covered by a regression test that fails on the old code.
  - If the broker was unreachable at boot, the uplink never retried its ack subscription, so nothing uploaded until a restart. It now retries from the pump with a backoff.
  - Any loaded low-voltage dip was treated as the empty point, even if discharge continued, which could turn about 7 Ah of a 100 Ah battery into a "full" capacity estimate. Only a confirmed cutoff now counts: the latest loaded low reading, then the load drops within 10 minutes.
  - An expired full-charge reference kept every later sample in memory. It now pins samples only while an open outage still needs it.
- **Weak:** Observe must stay powered during outages, or every outage is also an observer outage. On site it must be on the battery-backed circuit or have its own UPS. This is a pilot wiring question.
- **Wrong:** "PUBACK only after the handler finishes". Under mqtt.js that deadlocks any handler that publishes; the application-level ack is the receipt.
