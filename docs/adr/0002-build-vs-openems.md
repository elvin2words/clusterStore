# ADR 0002: Device integration — build on OpenEMS or continue this stack

- Status: Accepted for Milestones 1–4; revisit at pilot equipment selection
- Date: 2026-12-22

## Context

ClusterStore Observe needs to read a handful of signals from one real solar, battery and generator site: inverter AC/DC power, battery voltage, current, temperature and BMS state, grid presence, and the generator run state if available. It must never write to that equipment. The value we are testing is **outage-based capacity evidence, autonomy forecasting and signed records**. It is not device-driver breadth.

OpenEMS is the obvious open-source alternative for the device layer.

## What was checked (2026-12-22)

From the upstream README at <https://github.com/OpenEMS/openems>:
- **Licences:** "OpenEMS Edge / OpenEMS Backend … Eclipse Public License version 2.0". "OpenEMS UI … GNU Affero General Public License version 3".
- **Scope:** "OpenEMS Edge runs on site, communicates with devices and services, collects data and executes control algorithms". The Backend aggregates Edges, and the UI is a browser and phone UI.
- **Device modules in the tree** (directory names only, not support claims): `io.openems.edge.bridge.modbus`, `io.openems.edge.bridge.mqtt`, battery modules including `pylontech`, `soltaro` and `bydcommercial`, battery-inverter modules including `refu`, `sinexcel` and `kaco.blueplanetgridsave`, and ESS controllers such as time-of-use and grid-optimised charge.
- The OpenEMS docs describe a generic SunSpec PV-inverter implementation and a Modbus bridge covering Modbus/RTU and Modbus/TCP (<https://openems.github.io/openems.io/openems/latest/edge/device_service.html>). The "Implementing a device" guide builds Java OSGi bundles in Eclipse on the j2mod Modbus library (<https://openems.github.io/openems.io/openems/latest/edge/implement.html>).

**Not verified:** the openems.io introduction and architecture pages timed out, so the cycle model, Java version and minimum hardware are unconfirmed. I have not run OpenEMS.

## Options

| | A. Continue this TS stack | B. OpenEMS Edge as the edge runtime | C. OpenEMS Edge as a read-only device sidecar feeding Observe |
|---|---|---|---|
| Device coverage | One Modbus TCP client and file shims today; we write each map ourselves | Largest: dozens of drivers maintained upstream | Same coverage as B for reads |
| Fit to "Observe cannot write" | Enforced structurally in our own interfaces (M2) | Edge is built to control: we would have to show that no write controller is configured and no write channel is used | Observe gets data through a read API. OpenEMS itself can still write, so it must be configured with no ESS controllers |
| Differentiator (capacity evidence, forecast, signing) | Ours either way | Java/OSGi bundles, or a separate service | Ours, in TS |
| Licence impact | None | EPL-2.0 is weak, file-level copyleft: changes to EPL files must be shared if distributed, separate modules can stay proprietary. The AGPL UI is not needed | Same as B, and the boundary is cleaner (process and API) |
| Deployment | Node 24, single process, no deps | JVM plus OSGi runtime on the edge box | Two runtimes on one box |
| Team skill / velocity | Existing code, tests and CI | New language and framework | Moderate |
| Cost to change later | Low: device reads sit behind ports | High | Low |

## Decision

**Continue this stack (A) for Milestones 1–4. Do not migrate.**

1. Observe needs one equipment combination. Writing and testing one read-only register map is cheaper than adopting and hardening a JVM control platform on the edge.
2. The read-only guarantee is easiest to prove when the device interfaces have no write methods at all. OpenEMS is a control platform, so the guarantee there becomes a matter of configuration.
3. The differentiating work is the evidence chain, estimation and forecasting. It sits above the device layer and is the same work under either option.

**Revisit (option C)** when the pilot equipment is chosen. If OpenEMS already has a maintained driver for that exact inverter or BMS and we do not, use OpenEMS as a read-only sidecar and consume its data. That beats writing a register map from a datasheet we cannot validate. Also revisit if real customer demand needs a third device family.

## Consequences

- Device access stays behind small read-only ports (`ObserveSource`, M2), so a later OpenEMS-sidecar source is one adapter.
- We will not ship vendor register maps we have not validated against a device or an official datasheet.
- We will not use the OpenEMS UI (AGPL-3.0).
- If an OpenEMS driver's register map is used as a *reference* for our own map, record its EPL-2.0 origin in the file header.
