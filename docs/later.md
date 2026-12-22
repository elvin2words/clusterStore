# Later — deliberately deferred ideas

These ideas are good but not to be built now. Each needs evidence from the Observe pilot, or hardware that does not exist yet, before it earns engineering time. Each entry gives the condition that would make it worth starting, and the condition under which to drop it.

| Idea | Why deferred | Start when | Abandon if |
|---|---|---|---|
| **Active control** (ClusterStore Control: site-level inverter dispatch for peak shaving or generator reduction) | Needs commissioning procedures, protection review and a vendor control interface validated on real equipment | A pilot customer has a quantified cost problem that read-only advice cannot solve, and the inverter's control interface is documented | Shadow-mode logs show the advice would rarely change outcomes |
| **Node-isolating active capacity tests** (test one module while others carry the load) | Needs converter-interfaced or independently isolatable storage (ADR 0001, topology B) and enough reserve | Passive outage-based estimates prove too sparse or too uncertain for buyers | Passive estimates are good enough for the buyers who pay |
| **PowerHive BMS / power electronics** (per-module DC-DC, module identity, anti-theft enrolment) | Capital-intensive hardware; the current node has contactors only | Pilot evidence shows paid demand for mixed-age expansion or module-level testing | Expansion customers are served adequately by AC-coupled additions |
| **Heterogeneous / mixed-age expansion orchestration** | Depends on topology B or C plus control | As above | As above |
| **Virtual energy pools / reserve allocation** (critical, flexible and committed capacity) | Needs trustworthy usable-capacity numbers first (M3/M4) and control | Autonomy forecasts are calibrated on real sites | Customers think in "hours of backup", not pools |
| **Multi-objective optimisation / MPC** (tariff, fuel, degradation) | No actuator authority in Observe; no field data to calibrate | Control is approved and at least 3 months of site data exist | Simple rule-based advice captures most of the value |
| **Energy trading / VPP / grid services** | Market rules, contracts and metering prerequisites absent | A market and counterparty exist | — |
| **Digital twin studio** (Energy Sandbox integration, expansion what-ifs) | The simulator in M3 is for validating estimators only | Sales needs sizing studies that customers pay for | — |
| **Multi-vendor device support** | One equipment combination first | A second paying site uses different equipment | — |
| **Billing / service-level contracts / Resilience-as-a-Service** | Demand unproven; capital risk | Signed paid trials and calibrated forecasts | Customers will not accept measured-not-guaranteed terms |
| **Financing and insurance evidence packages** | Needs evidence history plus a counterparty who states what they would accept | A lender or insurer specifies the evidence they would rely on | Counterparties will not rely on device-signed data |
| **Regulatory battery passport alignment** (e.g. EU Battery Regulation digital passport) | Our health record is an internal evidence format, not a regulatory passport | A customer or market needs the regulatory format | — |
| **AI-assisted diagnostics / explanations** | Transparent physics and statistics first; no data to justify ML | Real data shows patterns that simple models miss | — |
| **Telecom profile** (multi-site energy assurance for towers) | Needs a telecom pilot partner; respect employer IP boundaries | An authorised telecom operator pilot | — |
| **Orion integration** | Must not become a dependency for safe operation | Observe has stable APIs and an Orion use case is defined | — |
| **Firmware signature verification and secure boot** | Needs a vetted crypto library and key management | Native hardware is back on the roadmap | — |
| **Modbus RTU writer / CAN transmitter for overlays** | Observe is listen-only by rule | Control is approved | — |
