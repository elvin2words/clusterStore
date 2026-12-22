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
| M0 Establish the truth | Done (CI defined, not yet run) | See §M0 |
| M1 Capability-aware assets | Done | See §M1 |
| M2 ClusterStore Observe runtime | Not started | |
| M3 Outage intelligence | Not started | |
| M4 Battery Proof | Not started | |

### M0 — evidence (2026-12-22)

- Fresh clone of the branch: `npm ci`, `npm run check`, `npm test` (31/31), `test:reference-model` (3/3), `test:overlay-adapter`, `sim:smoke` (asserting), `build`, and `check:live-readiness` (23 pass, 2 warn, 0 fail) all pass.
- Firmware host CTest: 5/5 suites pass. Built locally with zig cc, CMake and Ninja in a scratch directory.
- CI workflow is defined ([.github/workflows/ci.yml](../.github/workflows/ci.yml)) with Node, firmware-host and firmware-arm jobs. **It has never run.** It must not be called green until it has.
- ADRs: [0001 power topology](adr/0001-power-topology.md), [0002 build vs OpenEMS](adr/0002-build-vs-openems.md).

### M1 — evidence (2026-12-22)

- `packages/contracts/src/capabilities.ts` defines the profile. Each asset declares its kind, topology, control authority (`observable < advisory < switchable < dispatchable`), its signals (unit, sample period, source measured / device-reported / estimated / configured, confidence, optional accuracy), its limits and its validation basis.
- Physics rules are enforced at load: a `dc_parallel_member` cannot be dispatchable, a `measurement_point` and an `unknown` kind are observable only, and dispatchable needs a validation basis. An invalid profile stops the EMS from starting.
- Undeclared assets resolve to `observable`. The EMS never sends them a command and never isolates them; the gap is journalled.
- Switchable assets get contactor commands with zeroed per-node current. Site-level power still goes to the inverter. The EMS rejects per-node `force_*` and SoC/temperature-weighted strategies that no asset can execute.
- `npm test`: 37/37, including 6 capability tests. Example configs declare the native nodes as `dc_parallel_member` / `switchable` with validation basis `none`, and live-readiness warns about that.
- Behaviour that changed: per-node setpoints to non-dispatchable nodes (physically invalid, ADR 0001), and commands to undeclared nodes (an unsafe default). Test fixtures declare *simulated* converter-interfaced nodes, so allocator tests stay meaningful.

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
| Bridge MQTT (in-house client, QoS1, LWT, mTLS config, reconnect) | host-tested against a fake broker | To be replaced by a maintained library (M2) |
| Telemetry buffer | host-tested | Unbounded JSON file; replaced in M2 |
| EMS state persistence across restart | designed | Not implemented |
| Energy counters | implemented | Integrate over the configured interval, not the measured elapsed time; fixed in Observe |

### Firmware (STM32G474 native node)

| Capability | Label | Notes |
|---|---|---|
| Node state machine, contactor and precharge sequencing | host-tested (C) | |
| Dual-slot boot control, persistent state, event journal, CRC32 | host-tested (C) | Duplicate libs removed; one implementation |
| ARM images (bench, native node, bootloader) | implemented | Built by `build-g474-hal.ps1`; CI job defined, not run; no board bring-up evidence |
| SoC estimation | **absent** | `default_soc_pct = 50` constant |
| Current regulation | **absent in hardware** | Contactors only (ADR 0001) |
| Firmware signature verification | designed | Needs a vetted crypto library |

## Open questions for the owner

1. Native node and PowerHive hardware: is there a schematic or BOM? Contactor vs MOSFET, shunt rating, and whether a DC-DC stage exists. (ADR 0001 §6.)
2. Pilot site equipment: inverter, battery and BMS models, coupling, and what monitoring is already attached.

## Known wrong or weak assumptions

- **Wrong:** "software dispatch implies physical dispatch" (ADR 0001).
- **Wrong:** "zero runtime dependencies justifies a hand-written MQTT client". It is being replaced in M2.
