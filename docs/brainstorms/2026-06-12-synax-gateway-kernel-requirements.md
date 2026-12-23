---
date: 2026-06-12
topic: synax-gateway-kernel
---

# Requirements: Synax Gateway Kernel

## Summary

Synax is to be reshaped into a group-first, plugin-based AI gateway kernel usable independently as a library. Callers normally use a group; precise control uses `group/model`. High availability, strict model selection, context enhancement, same-format passthrough, statistics and health should be composable strategies on one core pipeline.

The central tradeoff is to stabilize core/kernel API, model addressing, lifecycle projection, passthrough semantics, event facts and security boundaries before expanding server/web persistence, aggregation, charts and administration. Core must remain lean and independent; server/web may build heavier business capabilities on core events.

---

## Problem Frame

Synax already has an early Provider -> Group -> Dispatcher design. `packages/core/src/model-resolver.ts` supports group and `group/model` addressing, and `packages/core/src/dispatcher-runner.ts` turns a group into candidate providers for the dispatcher. The core direction is sound.

This path is not yet a complete gateway kernel. `packages/core/src/synax.ts` manages providers/groups/dispatchers, plugin registry access, clients and runtime changes without lifecycle, health, remove, request tracking or a stable event model. `Metrics` in `packages/sdk/src/common/types.ts` covers only provider-level latency, error rate and health, and cannot express token attribution, attempts, user and group dimensions or same-format passthrough state.

Server and CLI already consume these unstable core semantics. `packages/server/src/server.ts` exposes a configuration API and partly synchronizes runtime, but provider/group deletion still requires restart and endpoints mount only at startup. Expanding web or endpoints first would force upper layers to be reworked when core APIs change.

---

## Key Decisions

- **Group-first is Synax's primary contract.** Callers use a group by default without knowing the actual provider/model; precise selection is explicit.
- **Groups must be discoverable.** Core/server must expose groups as primary model choices rather than hiding available capabilities in configuration.
- **`group/model` is a deterministic escape hatch.** `model` must be a stable member id or alias within the group; duplicates, ambiguity and absence must fail fast.
- **Core is a gateway execution kernel, not an HTTP server.** `@synax-ai/core` must be independently usable without Hono, endpoint routes, databases, statistics storage or web UI.
- **Endpoint implementations do not enter core.** Endpoint plugins handle HTTP/SSE/protocol ingress; SDK carries protocol descriptions, request envelopes and plugin contracts; route registration, Hono handlers and HTTP auth belong to server/endpoint plugins.
- **Same-format passthrough optimizes the data plane without bypassing the gateway.** Matching endpoint and provider protocols may skip request/response conversion, but routing, dispatcher, provider selection, lifecycle, logs, statistics, health and policy still pass through core.
- **Passthrough must be observable.** It cannot lose request id, attempts, usage, timing, stream milestones or resolved metadata; if observation contracts cannot be met, `auto` must downgrade and `require` must fail fast.
- **Policy and dispatcher authority are separate.** Policy validates, authorizes, filters, annotates and constrains; dispatcher controls candidate execution order, retry, race, failover and final attempt execution.
- **High availability is not hard-coded in core.** Core provides health signals, attempt records, candidate execution and lifecycle primitives; dispatcher or policy plugins compose failover, race, round-robin and strict strategies.
- **Token and request statistics belong at the core boundary, but aggregation does not.** Providers can supply raw usage; core emits lightweight request/attempt facts; server owns persistence, minute/hour/day aggregation, TPM/RPM, trend queries and chart data.
- **Token correctness requires provenance, mapping and confidence.** Synax cannot assume vendor usage fields are accurate or synonymous. Preserve raw usage, declare normalization mappings and label each normalized field as provider exact, derived, estimated, unknown or disputed.
- **Synax exposes its own gateway runtime projection.** Nerax plugin status may remain coarse; Synax combines it with current operation, health, configuration status and logs for CLI/web display.
- **Security defaults must be decided in requirements.** Plugin trust, provider secrets, management API access, caller identity sources and log privacy cannot wait until web/server implementation.

---

## Milestone Slicing

**P0: first gateway-kernel milestone**

- group-first model contract, group catalog, `group/model` deterministic identity.
- core-only library API and endpoint-free package boundary.
- pipeline skeleton with policy, enhancer hook, dispatcher runner, provider execution and recorder events.
- same-format passthrough semantics, including `never` / `auto` / `require` and required observability hooks.
- gateway lifecycle projection for runtime, provider and dispatcher; endpoint/enhancer lifecycle can remain operation-event based in P0.
- request/attempt/timing/raw usage facts sufficient for server-side analytics.
- baseline security contract for plugin trust, secrets, management API access and telemetry redaction.

**P1: server/web analytics and operations depth**

- standardized usage taxonomy, estimator provenance, confidence and disputed usage behavior.
- endpoint/enhancer lifecycle as stable first-class query targets.
- server persistence, window aggregation, quota/billing policy hooks and chart query API.
- web information architecture, accessible log/stat/chart views and data-quality drilldown.
- plugin developer kit, scaffold, packaging workflow and fixture host.

P0 must not require inventing a full plugin platform or analytics database. P1 must consume P0 core events rather than re-instrumenting execution separately.

---

## Actors

- A1. **Core library user:** Imports `@synax-ai/core` into an application or agent framework and calls the gateway through a group.
- A2. **HTTP gateway caller:** Calls Synax through server endpoints such as OpenAI-compatible, Responses or Anthropic.
- A3. **Synax administrator:** Configures providers, groups, dispatchers, endpoints, policies and plugins through CLI or future web UI.
- A4. **Plugin author:** Implements provider, dispatcher, endpoint, context enhancer, recorder or policy extensions.
- A5. **Dispatch strategy author:** Implements dispatchers or policies for strict model selection, high availability, cost or latency preference.
- A6. **Server/Web operator:** Views status, logs, usage, latency, errors, provider health and data quality.

---

## Requirements

**Core contract**

- R1. Synax must support `model: "<group>"`, meaning the group and dispatcher choose the actual provider/model.
- R2. Synax must support `model: "<group>/<model>"`, selecting the specified model only within that group.
- R3. Core must provide a group catalog with group id as the primary callable model choice, exposing capabilities, availability, health summary and optional precise `group/model` entries.
- R4. The `model` in `group/model` must resolve to a stable member id or explicit alias within the group; duplicate provider-native names across providers must be disambiguated with aliases or fail fast.
- R5. Provider-native model ids should be internal group-member mappings or metadata, not public cross-provider precision syntax unless explicitly configured as Synax aliases.
- R6. Every model call must produce a stable request id and expose at least group, requested model, actual provider and model, dispatcher, execution mode, passthrough mode, attempt count and final status in recorder events.
- R7. Where endpoint protocols support response metadata or headers, return request id and safely disclosable resolved metadata; otherwise recorder events are mandatory.
- R8. The core API must work independently without server, endpoint plugins, CLI or web.
- R9. Core should not depend on HTTP frameworks, route objects, endpoint implementations, databases, statistics stores or chart implementations.

**Pipeline and policy**

- R10. Core must provide a unified request pipeline for policy checks, context enhancement, dispatcher selection, provider execution, statistics and response attribution.
- R11. Policy may only validate, authorize, filter candidates, annotate constraints, require or deny passthrough and reject requests; it must not execute provider candidates, implement retry/race or convert protocols.
- R12. Dispatcher determines execution order, retry, race, failover and final attempt on policy-filtered candidates; it must not convert endpoint protocols.
- R13. Context enhancer must be an independent extension point that can modify requests based on endpoint protocol, group, caller or configuration. P0 may expose an in-process hook; P1 can complete external plugin authoring experience.
- R14. Same-format passthrough must not be used when an enhancer or policy changes request/response semantics.
- R15. High availability must be implemented through dispatcher or policy extensions; core supplies only signals and execution primitives.
- R16. Validate strict model, group policy and caller policy before dispatch; `group/model` must not bypass group policy or authorization.

**Endpoint and protocol**

- R17. Endpoint plugins must declare their fixed ingress protocol without requiring users to write it in configuration.
- R18. Provider plugins must declare supported raw protocols and same-format request/response passthrough support.
- R19. Endpoint configuration may control passthrough, with `never`, `auto` and `require` intents.
- R20. P0 defaults to `never` unless endpoint/provider explicitly declare compatibility, observation hooks are available and configuration selects `auto` or `require`.
- R21. `auto` uses passthrough when protocols match, no semantic rewrite occurs and observation hooks are available; otherwise it falls back to a normalized or conversion pipeline.
- R22. `require` must fail before provider execution with a diagnostic error if complete same-format passthrough is unavailable; it must not silently downgrade.
- R23. Same-format passthrough skips only protocol conversion, not group resolution, policy, dispatcher, provider selection, lifecycle, logs, statistics, health or recorder.
- R24. Incompatible endpoint and provider protocols must use a normalized or conversion pipeline.
- R25. Passthrough-capable providers or endpoints must provide control-plane extraction hooks for status, timing, resolved metadata, raw usage, normalized usage and stream milestones; do not enable passthrough when recorder requirements cannot be met.
- R26. SDK must separate protocol descriptor, core request envelope and endpoint route registration; route registration, Hono-like handlers and HTTP response writing belong to server/endpoint plugins, not core.

**Lifecycle and observability**

- R27. P0 must expose queryable gateway status for Synax runtime, provider and dispatcher; endpoints and enhancers need at least operation events in P0, with stable lifecycle in P1.
- R28. Synax gateway status must project Nerax plugin status, current operation, health, runtime config and recent failure causes without changing Nerax's base status enum.
- R29. Lifecycle must distinguish entity lifecycle, current operation, health status, config status and display status, rather than mixing them in one enum.
- R30. Entity lifecycle must express at least `created`, `running`, `stopped`, `failed`, `destroyed`; `loading`, `starting`, `stopping`, `health-checking` and `reconfiguring` should be operation phases or display statuses.
- R31. Health must express at least `unknown`, `healthy`, `degraded`, `unhealthy`; configuration status must express at least `current`, `pending_restart`, `removed`, `stale`.
- R32. Installation, activation, loading, startup, shutdown, health checks, reconfiguration and deletion must produce operation id, step name, phase, timestamp, result, failure cause and related logs.
- R33. Runtime operations should define observable retry, cancel, timeout, partial success and subscription-lost behavior; unsupported cancel must be explicitly reported.
- R34. Core must record success, failure, duration, error attribution and associated operation/request id for each request and candidate attempt.
- R35. Core observability must use lightweight events or callbacks without hard dependencies on databases, HTTP servers, time-series stores or charts.

**Usage events and analytics support**

- R36. P0 usage events must provide request/attempt facts: request id, attempt id, timestamp, duration, status, error category, endpoint and protocol, group, requested model, resolved provider/model, dispatcher, execution mode, passthrough mode and caller identity source.
- R37. P0 usage events must preserve raw provider usage; missing fields must be `unknown` or `null`, never filled with zero or guessed by core.
- R38. Core must emit a subscribable request/attempt usage event stream from which server can calculate tokens, TPM, RPM, request counts, success/failure rates, first-token time, total response time and provider response time.
- R39. P1 normalized usage should cover at least input total, input no-cache, cache read, cache write, output total, reasoning output and total tokens.
- R40. Every normalized usage field must carry source and confidence, distinguishing provider exact, provider mapped, derived, estimated, unknown and disputed.
- R41. Provider plugins must declare mapping semantics from raw usage to Synax standard fields; core must not guess vendor field meanings.
- R42. Each usage mapping version must declare estimator identity, tokenizer/model revision, dispute threshold and behavior without a trustworthy estimator.
- R43. When provider usage differs from local estimates or streaming observations beyond the declared threshold, core must preserve raw provider values and mark disputed rather than silently overwrite them.
- R44. Estimators are validation or missing-data compensation sources only and cannot replace exact provider usage; server/web must distinguish estimated data in displays.
- R45. Streaming calls must record first-token time; if a provider omits streaming usage summary, core must mark usage unknown or estimated.
- R46. Multi-attempt requests must retain usage and duration for every attempt even when a later candidate succeeds.
- R47. Caller identity may be absent and must have a source label distinguishing at least `unknown`, `host_asserted` and `server_authenticated`; core should not perform API key authentication, user database access or IP attribution.
- R48. Server/web aggregation and charts must preserve usage data quality and must not silently combine exact, mapped, estimated, unknown and disputed values into an unlabeled total.
- R49. Core should not calculate TPM/RPM, aggregate historical windows, deduct quotas, produce billing reports or query line-chart data; these belong to server/web or external recorders.

**Runtime configuration**

- R50. Runtime configuration changes for providers, groups, dispatchers and endpoints must have consistent semantics; saved configuration must not leave runtime state inexplicable.
- R51. On provider or group deletion, runtime must clearly enter config/display states such as `removed`, `stopped` or `pending_restart` and expose the reason to administrators.
- R52. Server configuration APIs must build on core lifecycle and runtime status rather than maintaining separate implicit state.
- R53. Web and CLI must use the same server/core status to distinguish installing, starting, loading, failed, healthy, degraded, removed and restart-required states.

**Security and trust**

- R54. P0 plugins should explicitly use the trusted-installed-code boundary and declare capabilities, protocols, usage mappings and data categories they need; Synax must validate declarations and minimize sensitive input.
- R55. Provider/API keys must be treated as secrets, injected via environment variables or secret sources and excluded from ordinary logs, usage events, HTTP responses and unredacted configuration exports.
- R56. Provider secrets must be rotatable without leaking historical logs; only the actual provider execution path may read secrets needed for execution.
- R57. Server management, configuration, plugin installation, runtime control and statistics APIs default to local-only; remote exposure requires explicit authentication and authorization.
- R58. HTTP/server callers must be bound to a server-authenticated or host-asserted principal before entering core context; group/model access must be authorized before dispatch.
- R59. Telemetry, usage events and lifecycle logs must exclude prompt bodies, raw Authorization headers, provider keys and unredacted errors by default; server/web must define retention, deletion and viewing permissions.
- R60. Plugin-declared protocols, usage mappings, capabilities and passthrough support cannot be trusted without validation; core/server must structurally validate at registration or load and record plugin/version provenance at runtime.

**Package boundaries**

- R61. `@synax-ai/sdk` should contain public types, plugin contracts, protocol ids and descriptors, request envelopes and endpoint/provider/dispatcher/enhancer/recorder/policy interfaces.
- R62. `@synax-ai/core` should contain the group-first gateway kernel, pipeline, dispatcher runner, lifecycle projection, lightweight events and library API.
- R63. `@synax-ai/server` should contain HTTP service, configuration API, endpoint mounting, runtime API, authentication/caller identification, statistics persistence and aggregation queries.
- R64. `@synax-ai/cli` should manage and configure the local server, without implicit import side effects starting the core service.
- R65. `@synax-ai/web` should provide administration, configuration, status, logs, charts and usage reports; core must not depend on it.
- R66. Web status, logs, statistics and charts must support keyboard operation, status expressed beyond color alone, tabular alternatives to charts, readable live updates and narrow layouts.
- R67. Web information architecture should prioritize system health, provider/group routing, usage/cost, latency and error investigation; page layout and chart components may be designed later.

**Release readiness**

- R68. Build, typecheck, test, package exports, CLI bin and documentation must agree before release.
- R69. README/API docs must not claim unimplemented clients, methods or lifecycle behavior.
- R70. Package exports must specify ESM/CJS/module semantics so consumers do not import the wrong format.

---

## Key Flows

- F1. **Group discovery**
  - **Trigger:** A1 or A2 needs available model choices.
  - **Actors:** A1, A2, A6
  - **Steps:** Core/server exposes group id, capabilities, health summary and optional `group/model` entries from the group catalog.
  - **Outcome:** Callers see groups as primary choices and select a specific member only when precise control is needed.

- F2. **Core library group call**
  - **Trigger:** A1 calls `@synax-ai/core` with `model: "<group>"`.
  - **Actors:** A1, A5
  - **Steps:** Core resolves the group, creates request context, runs policy/enhancer, passes candidates to the dispatcher, executes the provider and records request/attempt/usage.
  - **Outcome:** The caller gets a model response and can trace the actual provider/model via metadata or recorder.

- F3. **Explicit model inside group**
  - **Trigger:** A1 or A2 passes `model: "<group>/<model>"`.
  - **Actors:** A1, A2, A5
  - **Steps:** Core filters only group members matching the stable id or explicit alias; policy first authorizes and checks constraints, and dispatcher still controls execution strategy.
  - **Outcome:** Missing or ambiguous models fail with a diagnostic error; otherwise only matching candidates execute.

- F4. **Endpoint to core request**
  - **Trigger:** A2 calls a server endpoint.
  - **Actors:** A2, A3, A4
  - **Steps:** The endpoint plugin receives HTTP/SSE, attaches its fixed protocol declaration, authenticated caller context and raw request context, then lets the core pipeline determine execution.
  - **Outcome:** The endpoint plugin writes the core result to the HTTP response without bypassing the core control plane.

- F5. **Same-format passthrough**
  - **Trigger:** Endpoint and actual provider protocols match and policy permits `auto` or `require` passthrough.
  - **Actors:** A2, A4, A5
  - **Steps:** Core completes group/policy/dispatcher/provider selection and control-plane processing, confirms no enhancer/policy semantic rewrite and validates observation hooks.
  - **Outcome:** `auto` passes through when eligible and otherwise downgrades; `require` fails fast when complete passthrough is impossible. Successful passthrough retains logs, statistics, health and audit.

- F6. **Context enhancement disables passthrough**
  - **Trigger:** An enhancer must inject Codex tools, rewrite system/developer messages or add context.
  - **Actors:** A2, A4
  - **Steps:** Core marks the request semantically modified, skips same-format passthrough and uses a normalized or mutable pipeline.
  - **Outcome:** The call gains enhancement and statistics show that execution was not passthrough.

- F7. **Runtime operation visibility**
  - **Trigger:** A3 installs a plugin, adds a provider, starts an endpoint, reconfigures a group or runs a health check.
  - **Actors:** A3, A4, A6
  - **Steps:** Core/server emits operation id, steps, phase, gateway status, health, config status and related logs; CLI/web subscribes and displays the current step, result and failure cause.
  - **Outcome:** Administrators can distinguish installing, starting, running, degraded, failed, removed, restart-required and stopped, and trace related logs.

- F8. **Server usage analytics**
  - **Trigger:** A2 makes repeated server model requests and A3 opens the statistics dashboard.
  - **Actors:** A2, A3, A6
  - **Steps:** Core emits lightweight usage events for each request/attempt; server persists and aggregates by time window while retaining raw usage, normalized usage and data quality.
  - **Outcome:** Server/web displays cumulative tokens, TPM, RPM, request count, success/failure rates, first-token time, total response time and group line charts, labeling estimated, unknown and disputed data.

---

## Conceptual Flow

```mermaid
flowchart TB
  Caller["Caller or endpoint plugin"] --> Envelope["Request envelope with group, caller and protocol context"]
  Envelope --> Resolve["Resolve group or group/model"]
  Resolve --> Policy["Policy validates, authorizes, filters and annotates"]
  Policy --> Enhance{"Enhancer or policy mutates request semantics?"}
  Enhance --> Dispatch["Dispatcher plans candidate execution order, retry or race"]
  Dispatch --> Compat{"Selected provider protocol matches endpoint protocol?"}
  Compat --> Hooks{"Passthrough observer hooks available?"}
  Hooks -->|yes, no mutation| Passthrough["Same-format passthrough data plane"]
  Hooks -->|no, require| FailFast["Fail before provider execution"]
  Hooks -->|no, auto| Normalize["Normalize or transform request"]
  Compat -->|no| Normalize
  Enhance -->|mutation| Normalize
  Passthrough --> Execute["Execute selected candidate"]
  Normalize --> Execute
  Execute --> Events["Core emits request, attempt, lifecycle and usage facts"]
  Events --> ServerAgg["Server persists, aggregates and preserves data quality"]
  Events --> Response["Response or recorder metadata with request id and resolved model"]
```

---

## Acceptance Examples

- AE1. **Covers R1, R6.** Given a caller sends `model: "default"`, when the selected dispatcher uses `openai/gpt-4.1`, then the caller does not need to know that model in advance, and the execution record still exposes the resolved provider/model.
- AE2. **Covers R2-R5.** Given group `coding` contains `claude-sonnet` and `gpt-4.1`, when a caller sends `model: "coding/claude-sonnet"`, then Synax only considers candidates for that stable group member id or alias.
- AE3. **Covers R3.** Given a caller asks for available models, when core/server returns model choices, then group ids are primary entries and concrete `group/model` entries are optional precision choices.
- AE4. **Covers R17.** Given an endpoint plugin represents OpenAI chat completions, when it is registered, then its protocol comes from plugin code rather than user-written endpoint config.
- AE5. **Covers R18, R23, R25.** Given a provider declares support for the same protocol as the endpoint, when no enhancer or policy mutates the request and passthrough is allowed, then request/response conversion is skipped but attempt, timing, metadata and usage events are still emitted.
- AE6. **Covers R14.** Given a Codex enhancer injects file-editing tools, when endpoint and provider protocol would otherwise match, then Synax must not use same-format passthrough for that request.
- AE7. **Covers R21-R22.** Given passthrough mode is `require`, when observer hooks are missing or an enhancer mutates the request, then Synax fails before provider execution with a diagnostic error instead of silently converting.
- AE8. **Covers R8, R9.** Given an application imports `@synax-ai/core` without server installed, when it configures providers and groups in memory, then it can still call the language gateway through core.
- AE9. **Covers R27-R33.** Given a provider is being activated, when activation is still running, then CLI/web can show an operation phase and related logs while entity lifecycle remains separate from health and config status.
- AE10. **Covers R36-R49.** Given server receives 100 requests over one minute, when core emits request/attempt usage events, then server can calculate RPM, TPM, success rate and latency trend without adding database or charting responsibilities to core.
- AE11. **Covers R39-R44.** Given a provider reports cache-read tokens but does not report cache-write tokens, when Synax normalizes usage, then cache read is mapped with provider confidence and cache write remains unknown rather than 0.
- AE12. **Covers R42-R43.** Given provider usage conflicts with a local estimator beyond a declared tolerance, when the request finishes, then raw provider usage is preserved and the normalized usage carries a disputed marker with estimator provenance.
- AE13. **Covers R45.** Given a streaming provider returns no final usage summary, when the stream completes, then core emits timing and status facts while marking token usage as unknown or estimated.
- AE14. **Covers R46.** Given the first provider attempt fails after consuming tokens and the second attempt succeeds, when the request finishes, then both attempt records remain available for server-side billing or analytics policy.
- AE15. **Covers R54-R60.** Given a management API installs a plugin or updates provider secrets, when server is not explicitly authenticated and authorized for remote access, then the operation is rejected or limited to local access.
- AE16. **Covers R61-R67.** Given endpoint contracts are exported from SDK, when an endpoint plugin registers HTTP routes, then route registration stays in server/endpoint plugin code and not in core.
- AE17. **Covers R68-R70.** Given a package is prepared for release, when build or exports are inconsistent with package metadata, then the release gate fails.

---

## Success Criteria

- A planner can implement the first gateway-kernel milestone without inventing whether endpoint implementation belongs in core.
- A downstream user can discover group choices and understand the model naming contract from the requirements alone.
- `group/model` is deterministic enough to support strict model use without bypassing group policy.
- Same-format passthrough is unambiguously defined as data-plane passthrough, not provider bypass, and has fail-fast `require` semantics.
- Token/usage accounting has lightweight core facts and server-side aggregation boundaries, so core stays independent while server can build sub2api-style analytics.
- Usage correctness is represented by raw values, mapping versions, estimator provenance, confidence and data-quality flags rather than blind trust in provider totals.
- CLI/web status display can be designed from lifecycle projection and operation event requirements without guessing hidden runtime states.
- Security-sensitive surfaces have baseline requirements before server/web management APIs are expanded.
- The requirements leave room for strict dispatchers and high-availability dispatchers without privileging either as the default.

---

## Scope Boundaries

**In scope for this requirements doc**

- Define the stable product/API contract for group-first model use.
- Define group discovery and deterministic `group/model` identity.
- Define the boundary between endpoint plugins, SDK contracts, core pipeline, server, CLI and web.
- Define same-format passthrough semantics, fail-fast behavior and control-plane observability requirements.
- Define lifecycle projection, operation logs, lightweight usage events and analytics support boundaries.
- Define baseline security requirements for plugins, secrets, caller identity, management APIs and telemetry.
- Define release-readiness expectations that block package consumption.

**Deferred for later**

- Full web UI feature design, screens and interaction details.
- Complete multimodal API surface for embedding, image, speech and video.
- Concrete dispatcher algorithms such as race, weighted failover, cost-aware routing or quorum.
- Specific storage schema for stats, logs and health windows.
- Specific chart components, dashboard layouts and query API shapes.
- Detailed plugin developer kit, scaffold and packaging workflow.
- Sandboxed or permissioned plugin runtime beyond the P0 trusted-installed-code model.

**Outside this product identity**

- A gateway that forces all users into one high-availability policy.
- A server-only proxy that cannot be reused as a library.
- Endpoint plugins that each implement their own isolated logging, routing and statistics stack.
- A core package that owns databases, time-series aggregation, billing reports or chart data APIs.
- Default request/response passthrough that skips core control-plane behavior.
- Management APIs that are remotely exposed without explicit authentication and authorization.

---

## Dependencies and Assumptions

- Nerax plugin, logger and storage packages remain the foundation for plugin loading, logging and durable config/stat storage.
- Nerax plugin lifecycle can remain coarse; Synax exposes gateway-facing lifecycle projection on top of Nerax status, operations, health and config.
- Provider plugins can expose protocol capability metadata without forcing endpoint code into core.
- Provider and endpoint plugins that support passthrough can expose observer/extractor hooks without doing full protocol conversion.
- Some provider token usage will be incomplete or provider-specific, so Synax must preserve raw usage and normalized usage separately.
- Token usage correctness is probabilistic across providers; Synax guarantees provenance, mapping and confidence labels rather than pretending every vendor field is equally authoritative.
- Server-side analytics may need its own storage and aggregation policy, but it should consume core events instead of re-instrumenting model execution.
- Detailed server/web threat modeling is still needed before public deployment, but the baseline auth, secret and telemetry requirements in this document are not optional.
- Existing docs that describe unimplemented lifecycle behavior will be revised once the core contract is finalized.

---

## Outstanding Questions

**Resolve Before Planning**

- None. This review resolved the previous passthrough default, endpoint lifecycle scope and metadata shape questions for the first gateway-kernel milestone.

**Deferred to Planning**

- OQ1. How should recorder events be stored in server mode: append-only log, rolling windows, aggregated snapshots, or a combination?
- OQ2. How should package exports be represented if the project keeps both CJS and ESM outputs?
- OQ3. How should web consume live lifecycle/log streams: SSE, WebSocket, polling, or server-sent event replay?
- OQ4. Which exact first set of endpoint protocols should be used to validate passthrough observer hooks?
- OQ5. Which storage and retention policy should server use for raw usage versus normalized usage?

---

## Sources and Research

- `docs/ideation/2026-06-12-synax-gateway-kernel-ideation.md`
- `packages/core/src/model-resolver.ts`
- `packages/core/src/dispatcher-runner.ts`
- `packages/core/src/synax.ts`
- `packages/sdk/src/common/types.ts`
- `packages/server/src/server.ts`
- `packages/core/README.md`
- `AUTO_TRACKING.md`
- `GRACEFUL_UPDATE.md`
- LiteLLM routing and load-balancing documentation
- Vercel AI Gateway documentation
- AI SDK middleware documentation
- OpenAI Responses API documentation
