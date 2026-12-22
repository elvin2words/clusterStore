# ADR 0001: Power topology of native nodes and what the software may claim

- Status: Accepted (evidence from the repository; hardware facts still to be confirmed, see §6)
- Date: 2026-12-22
- Deciders: project owner (confirmation pending), lead engineer

## 1. Question

Can a native ClusterStore node regulate its own battery current, or can it only connect and disconnect its pack? The answer decides whether the EMS's per-node current dispatch corresponds to anything physical.

## 2. Verdict

**The native node has contactors and current *sensing*, but no current-*regulating* actuator.** Per-node current dispatch to native nodes on a shared DC bus is **not physically achievable** with the hardware the firmware describes. The setpoint the firmware computes reaches no actuator.

| Capability | Present? | Evidence |
|---|---|---|
| Main contactor drive + feedback | Yes (GPIO) | `firmware/clusterstore-firmware/bsp/stm32g474/cube_generated/Inc/main.h:6-9,20-23`; `bsp/stm32g474/cs_bsp_g474.c:197-227` |
| Precharge drive + feedback | Yes (GPIO) | same lines as above |
| Pack current measurement | Yes (INA228 over I2C1) | `cube_generated/Inc/main.h:24-27`; `bsp/stm32g474/cs_ina228.h:26-31` |
| Pack/bus voltage, NTC temperature | Yes (ADC1) | `cube_generated/Inc/main.h:14-19` |
| CAN to the EMS | Yes (FDCAN1) | `cube_generated/Inc/main.h:28-31` |
| PWM / HRTIM / DAC (what a DC-DC converter would need) | **No** | Board init runs only GPIO, FDCAN1, I2C1, ADC1, IWDG and USART2 (`cube_generated/Src/cs_cube_g474_board.c:29-34`). No timer, HRTIM or DAC handle exists anywhere outside the vendor driver tree. |
| Platform API for a current actuator | **No** | `firmware/node-firmware/include/cluster_platform.h:26-50` exposes contactor/precharge drives, measurements, CAN, watchdog and flash. It has no current or converter operation. |
| Consumer of the computed current setpoint | **None** | `cluster_node_controller.c:244-270` writes `output->target_current_da` and `output->limited_current_da`. A repo-wide search finds no reader of either field outside `cluster_node_controller.{c,h}`. |
| SoC estimation | **No** (constant) | `firmware/clusterstore-firmware/app/cs_native_node_runtime.c:38` sets `default_soc_pct = 50U` |

The firmware also bounds charge and discharge setpoints (`cluster_command_manager.c:30`), and the controller ramps them (`cluster_current_ramp.h`). These are **bookkeeping**. They would become meaningful only if a converter or an external BMS honoured them.

The repository holds no schematics, BOM or PCB files, and nothing about the PowerHive 12 V/24 V BMS boards. The pin map's own README (`cube_generated/README.md`) says the final values must come from "the actual CubeMX project once the board file is regenerated on top of the real schematic". So this verdict describes **the board the firmware assumes**, not a board anyone has verified.

## 3. Topology options

### A. Direct DC parallel (what the native node implies)
Packs share one DC bus through their contactors, and current divides by each pack's open-circuit voltage and internal resistance. Software can **observe** each pack's current, **connect or isolate** a pack, and ask the site inverter for a total power. It **cannot** decide how that current divides between packs.
- Safe only for packs that are matched and manufacturer-approved, at similar SoC when connected (precharge limits inrush, not steady-state imbalance).
- Software capability: `observable` + `switchable` per pack. Dispatch happens only at site level, through the inverter.

### B. Converter-interfaced DC (each pack behind its own bidirectional DC-DC)
Each converter regulates its own pack's current, so per-node dispatch becomes real. It also allows mixed-age or mixed-chemistry packs and isolating one pack for a capacity test.
- Costs: a converter per pack, 2–4 % conversion loss each way (to be confirmed against a datasheet), thermal design, and control-loop interaction between converters and the inverter.
- The current board has no hardware for this. It would mean new power electronics (PowerHive scope, deferred).
- Software capability: `dispatchable` per pack.

### C. AC-coupled storage (each battery has its own inverter or hybrid inverter)
Each battery system is already controlled by its own inverter and BMS. ClusterStore coordinates at site level through the inverters' power setpoints, where the inverters allow it.
- This is the normal retrofit case: a typical solar plus battery plus generator site already has this.
- Software capability: `observable` per battery. Per inverter: `observable`, plus `dispatchable` only where a vendor control interface is documented and commissioned.

## 4. Decision

1. **Software may not claim per-node current control for native nodes.** In the capability model (Milestone 1), native nodes and overlay packs are `switchable` at most. The EMS must refuse to send per-node current setpoints to any asset that is not `dispatchable`.
2. **Site-level power is the only real dispatch path** in topologies A and C, through the inverter (`InverterPort.writeSetpoint`).
3. **The first product (ClusterStore Observe) is read-only** and works on topology C retrofits. It does not depend on this ADR being resolved in favour of B.
4. **Topology B** goes in `docs/later.md` as a PowerHive hardware question. It should be pursued only if pilot evidence shows that customers will pay for mixed-pack expansion or for active capacity testing.

## 5. Code affected by the verdict

These treat per-node current as controllable. Milestone 1 gates them on capability; nothing is deleted.

- `services/cluster-ems/src/dispatch.ts:63` `allocateCurrent()` and `:143` `buildNodeCommands()` produce per-node charge/discharge setpoints.
- `services/cluster-ems/src/ems-controller.ts:166-177`: builds node commands and writes them to the CAN bus every cycle. `:507-536` holds the strategy-specific allocation (equal, SoC-weighted, temperature-weighted).
- `packages/contracts/src/types.ts:105-106` (`chargeSetpointA`, `dischargeSetpointA`) and `packages/contracts/src/can.ts:71-72,210-230` (CAN encoding).
- `services/cluster-ems/src/adapters/bms-adapter.ts:31-42,110-128`: forwards per-node setpoints to overlay BMSs. A third-party BMS usually only accepts charge/discharge *limits* (CCL/DCL), which are ceilings and not a share of the current.
- `firmware/node-firmware/src/cluster_node_controller.c:84-99,244-270` and `cluster_current_ramp.c`: compute a setpoint that nothing consumes.
- Dispatch strategies `soc_weighted` and `temperature_weighted` mean something only for `dispatchable` assets.

What stays valid: contactor sequencing, precharge, isolation on fault, measurement, telemetry, the fault lifecycle and the site-level inverter setpoint.

## 6. What the project owner must confirm

1. Is there a schematic or BOM for the native node, or for the PowerHive 12 V/24 V BMS boards? Does either include a DC-DC stage, MOSFET current limiting, or only relays/contactors?
2. Is the main "contactor" a contactor, a relay, or a MOSFET switch? What are its rated current and its breaking capability under DC load?
3. Is the INA228 shunt rated for the full pack current? Which shunt value and current LSB are used? (`current_lsb_ua` is a configuration value in the code, not a measured one.)
4. Are the PowerHive BMS boards meant to sit *under* the native node (BMS does cell protection, node does contactor and telemetry), or to replace it?
5. For the first pilot site: which inverter, battery and BMS models are installed, and are they AC- or DC-coupled? This decides topology C details for Observe.

Until these are answered, every native-node hardware claim in this repository stays **designed / host-tested**, never hardware-verified.
