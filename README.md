# ClusterStore

ClusterStore's first product is **ClusterStore Observe**: a read-only edge device retrofitted to existing solar, battery and generator sites. It is built around one thesis, *every outage is a battery test*:

1. **Prove**: use real grid outages as natural capacity tests and keep a signed, tamper-evident battery health record.
2. **Predict**: say how many hours the site's load will last, with honest uncertainty.
3. **Advise**: log what it would have done (shadow mode) and compare that with what happened.

Observe cannot control equipment, and that rule is enforced in the code structure. The repository also holds the earlier cluster-controller stack (EMS, UtilityCore bridge, STM32G474 node firmware). It is kept and tested, but active control is deferred. See [docs/adr/0001-power-topology.md](docs/adr/0001-power-topology.md) for why per-node current dispatch is not physically achievable on the described node hardware.

**Project status, capability maturity and the roadmap live in one place: [docs/status.md](docs/status.md).**

## Requirements

- Node.js 24 or newer (CI uses 24), npm 10 or newer
- For firmware host tests: CMake 3.20+, Ninja and a C compiler
- For ARM images: `arm-none-eabi-gcc`

## Commands

Each command below passed on a fresh clone on 2026-12-22 (Windows, Node 24.22.1). The CI definition is [.github/workflows/ci.yml](.github/workflows/ci.yml). It first ran green on GitHub on 2026-12-22 at commit 06f3bff ([run 51108982954](https://github.com/elvin2words/clusterStore/actions/runs/51108982954)).

```sh
npm ci                        # install (dev dependencies only: typescript, tsx)
npm run check                 # type-check all workspaces
npm test                      # everything below in tests/: EMS, bridge, contracts, Observe M2-M4
npm run test:observe          # Observe only: read-only runtime, log, uplink, intelligence, proof
npm run test:reference-model  # JS reference model of node firmware (not the C code)
npm run test:overlay-adapter  # overlay BMS adapter
npm run sim:smoke             # asserted end-to-end simulator run (fault, ack, recovery)
npm run build                 # emit dist/ for the daemons
npm run check:live-readiness  # structure-check the example live config pair
```

ClusterStore Observe (all demo data is SIMULATED):

```sh
npm run demo:observe          # replay a simulated site through 3 outages: forecasts, capacity,
                              # sealed evidence, report, offline verification, tamper detection
                              # (writes demo-output/report.html, bundle.json, anchor.json)
npm run verify:observe -- demo-output/bundle.json --public-key demo-output/device.pub.pem --anchor demo-output/anchor.json
npm run keygen:observe -- --out <dir outside the repo>   # per-device Ed25519 evidence key
```

Windows-only helpers: `npm run audit:full` (runs everything above and skips firmware when no ARM toolchain is present), `npm run smoke:stack`, `npm run mqtt:mosquitto:check`.

Firmware host tests (CTest, the same code the images link):

```sh
cmake -S firmware/clusterstore-firmware -B build/fw -G Ninja -DCS_BUILD_TESTS=ON
cmake --build build/fw && ctest --test-dir build/fw --output-on-failure
```

ARM images: `npm run firmware:build:arm` (PowerShell), or see the `firmware-arm` CI job.

Daemons (after `npm run build`): `npm run start:ems`, `npm run start:bridge`. Example configs are in `services/*/config/example.*.json`.

## Layout

```text
packages/contracts/          shared types, CAN/MQTT codecs, command validation and signing input
services/cluster-ems/        site controller loop, fault manager, adapters (Modbus TCP, CAN shim, watchdog)
services/utilitycore-bridge/ MQTT uplink, command intake (signed commands), telemetry buffer
services/observe/            Observe: read-only sources, crash-safe log, uplink, intelligence/, proof/;
                             sim/ (simulator) and validation/ (acceptance harness) are kept apart from the estimator
firmware/node-firmware/      portable node controller (C): state machine, contactors, boot control, journal
firmware/clusterstore-firmware/  STM32G474 BSP, images, CTest host tests
docs/                        status.md (authoritative), adr/, later.md, specs; archive/ holds superseded docs
```

## Documentation

- [docs/status.md](docs/status.md): the single status tracker, with capability maturity and milestones
- [docs/adr/](docs/adr/): architecture decisions
- [docs/later.md](docs/later.md): good ideas deliberately deferred
- [docs/system-analysis-2026-12-22.md](docs/system-analysis-2026-12-22.md): the full repository analysis behind the current plan
- [docs/operations-runbook.md](docs/operations-runbook.md), [docs/deployment-guide.md](docs/deployment-guide.md): controller-stack operations (pre-Observe)
