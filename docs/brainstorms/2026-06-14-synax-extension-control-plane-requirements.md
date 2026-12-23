---
date: 2026-06-14
topic: synax-extension-control-plane
---

# Requirements: Synax Gateway Control Plane Boundaries

## Summary

Synax should remain a pure model gateway: core handles group routing, protocol conversion/passthrough, provider execution, lifecycle boundaries and usage facts. Authentication, rate limits, quota, billing, charts and business user systems belong primarily in server plugins, external policy services or calling applications; core supplies only the generic contracts needed for these external policies to work reliably.

---

## Problem Frame

The existing pipeline has policy, enhancer, dispatcher and recorder, but these mainly cover candidate filtering before entry, request rewriting, execution strategy and after-the-fact recording. `PolicyDecision` in `packages/sdk/src/gateway/types.ts` can return only candidates, passthrough mode and annotations; it cannot express deny, throttle, quota exceeded or capacity exceeded. `packages/core/src/dispatcher-runner.ts` runs policy only before the dispatcher, leaving no resource ownership point after policy returns.

This affects several standard gateway capabilities. Authentication needs server/endpoint or the calling application to resolve tokens, API keys or external identities to `CallerIdentity`, but core should not own HTTP authentication. Rate limiting, concurrency and quota need preflight, acquire, release and postflight settlement; a single `PolicyHook` cannot reliably release concurrency slots. Response moderation, redaction, unified errors and usage correction need a response-side counterpart to request enhancers. Cache hits, maintenance mode and mock responses need controlled short-circuiting rather than plugins rewriting dispatchers.

The issue is not adding a hook for every feature. A better direction is a few generic semantics upon which server/plugins or applications implement differentiated policies, while keeping `@synax-ai/core` independently usable, storage-free and independent of HTTP frameworks.

---

## Key Decisions

- **Core is a pure gateway, not an API management platform.** Core expresses routing, execution, lifecycle, rejection, insufficient capacity, resource boundaries and usage facts; server/plugins or applications own user systems, window algorithms, ledgers, estimators, persistence and cross-instance consistency.
- **Token facts belong to the gateway; token policy belongs outside.** Core may record provider-reported, mapped or estimated input, output, cache and usage quality; quotas, charges, plans, price lists and billing explanations do not enter core.
- **PolicyHook controls admission, not resource holding.** It suits one-time preflight decisions including authorization denial, RPS/RPM rejection, candidate filtering, passthrough constraints and quota prechecks.
- **ResourceLease manages resources across lifecycles.** Concurrency, stream and provider attempt slots and quota reservations need acquire/release/finalize boundaries; core must reliably trigger concurrency release rather than relying only on recorder events.
- **Authentication occurs in server/endpoint or applications.** Core consumes `CallerIdentity` and its source, without validating JWT, OAuth, API keys or user databases.
- **Server provides optional hosting capabilities without defining the business model.** Caller resolver, local analytics, management APIs, reference policy plugins and external policy adapters can live in server; complex tenants, plans, five-hour quotas, cost settlement and enterprise permissions belong to applications or external policy services.
- **Dispatcher remains responsible only for execution strategy.** Limit policies may filter candidates or wrap provider execution, but custom dispatchers must not be forced to understand rate-limit and quota implementations.
- **Response handling is an independent extension point.** Response moderation, redaction, metadata injection and usage correction must not misuse recorder, which is a passive facts outlet.
- **Cache should not be a core-specific concept.** Cache hits, maintenance mode and mock responses share controlled short-circuiting; plugins own storage and semantics.
- **Provider health probes serve high availability but are not dispatchers.** Active probes and circuit state may influence policy candidate filtering; dispatchers still choose the execution order of remaining candidates.

---

## Responsibility Split

| Layer | Responsible for | Not responsible for |
| --- | --- | --- |
| `@synax-ai/core` | Group/model/provider routing, protocol conversion or passthrough, dispatcher execution, lifecycle boundaries, structured decisions, usage facts, lightweight events | HTTP authentication, user databases, quota windows, billing, price lists, dashboards, persisted counters |
| `@synax-ai/sdk` | Public gateway contracts, decision, identity envelope, usage facts, rejection and extension interface types | Runtime storage, business policy, server API |
| `@synax-ai/server` | Optional endpoint host, caller resolver, local configuration, telemetry/analytics, management API, replaceable policy/lease plugin host | Long-term quota ledger, business tenant or billing models, a single mandated high-availability strategy |
| `@synax-ai/web` / `@synax-ai/cli` | Display server status, local operations and configuration flows | Recalculating quota, owning policy state, bypassing server/plugin contracts |
| Calling application | Product users, tenants, subscriptions, business quotas, billing, enterprise permissions and external policy services | Provider execution and protocol conversion internals |

This layering is the principal guardrail against making Synax heavy. Deployers may use `core` alone as a library, use `server` as a lightweight local gateway, or integrate Synax into a larger application that fully owns business policy.

## Boundary Decision Rules

Place future capabilities by these rules to avoid turning Synax from a model gateway into a complete API management/billing platform:

- **Gateway semantics necessary for correctness of every call belong in core.** Examples are group routing, candidate filtering, structured rejection, request/attempt/stream lifecycle, short-circuiting, usage facts and passthrough downgrade. External layers cannot implement these reliably without core support.
- **Deployment convenience, observation and local management belong in server.** Examples are trusted-header caller resolver, local management auth, telemetry store, analytics API, operation log, web/CLI data source and reference limit plugin. They must be replaceable and disableable, never prerequisites for core API use.
- **Business identity, plans, money, long-term ledgers and enterprise permissions belong to the calling application.** Examples are product users, tenants, subscriptions, five-hour/daily/weekly/monthly quotas, prepaid balance, price lists, billing, organization permissions, enterprise SSO and cross-instance consistency. Synax supplies policy/lease/usage facts and server adapters for integration.
- **Implementations needing databases, Redis, distributed locks or cross-process windows do not enter core.** They may be server plugins, separate services or application modules; core calls `PolicyHook`, `ResourceLeaseHook`, `ResponseHook` and recorder.
- **Protocol ingress and same-format HTTP passthrough data planes do not enter core.** Endpoint/provider plugins declare protocol and passthrough capabilities; core decides whether passthrough is allowed and records control-plane and fallback reasons.
- **Observation-only capabilities use recorder/server analytics.** They cannot be the sole mechanism for releasing concurrency, deducting quota or blocking execution; blocking requires policy or lease.

### Capability Placement Matrix

| Capability | Core must provide | Server may provide | Calling application should own |
| --- | --- | --- | --- |
| Authentication and caller identity | `CallerIdentity` envelope, source, tenant/key metadata propagation | Trusted header, management API token, reference API key auth, caller resolver | OAuth/JWT/SSO, user database, tenant relationships, enterprise permissions |
| Access admission | Structured `deny`, safe metadata, request rejection event | Simple group/model allowlist policy | Product ACL, organization policy, paid permissions |
| Short-window rate limits | `throttle` decision, retry/reset/limit fields, request lease boundary | Development/single-node reference RPS/RPM/TPM/concurrency plugins and status display | Production distributed limits, cross-region quota, account SLA |
| Long-window quota | `quota_exceeded` rejection, usage facts, reservation/settlement integration | External policy adapter and example plugins; no default authoritative ledger | Five-hour/daily/weekly/monthly quotas, plans, balance, charging, reset rules |
| Token statistics | Raw/standard usage, field provenance, quality, disputed/unknown | Retained events, RPM/TPM/trends, quality buckets, optional chart API | Billing interpretation, cost allocation, incorrect usage correction policy |
| Concurrency and resource use | Request/attempt/stream lease acquire/release/finalize | Single-process reference semaphore, replaceable lease adapter | Redis/DB/distributed lease, crash recovery policy |
| Cache and degradation | Generic short-circuit, result source, request/end facts | Local cache, maintenance/mock plugins | Product cache policy, cache ledger, business degradation rules |
| Provider health and circuit breaking | Health/capacity metadata, candidate filtering results | Probe/circuit plugin, runtime status API | Global operations systems, cross-cluster health decisions |
| Charts and management UI | Lightweight events and status projection | Analytics/query API, CLI/web display | BI reporting, financial reconciliation, enterprise administration |

### Token Boundary

Split token capabilities along the same line:

- Core answers what happened in this gateway request: input, output, cache hit, cache write, reasoning, total, raw provider usage, normalized mappings, field sources and quality.
- Core does not answer how much to charge, which plan to deduct from or whether failure counts as cost; those are business policies.
- When provider usage is missing, inconsistent or clearly wrong, core neither silently fills zero nor forcibly overwrites the provider value. It retains raw usage and labels standard fields `unknown`, `estimated`, `mapped` or `disputed`.
- Providers/plugins may declare usage mapping, tokenizer/estimator, mapping version and dispute threshold; server aggregates by quality bucket and provides trends/charts; the application decides whether quota/billing uses provider values, estimates, the larger value or a manual dispute process.
- Long-window quota preflight/reservation/settlement consumes these facts and must not require core to hold balances, windows or price lists.

### Default Product Posture

The default product is a gateway kernel with an optional host, rather than a built-in API billing platform:

- Default `core` and `sdk` deliver only contracts, pipeline boundaries, reliable lifecycle, structured rejections, usage facts and extension interfaces.
- Default `server` delivers endpoint hosting, management API, telemetry retention, analytics queries, status display and plugin mounting; it is not authoritative for quota/billing.
- Default `cli` and `web` consume server facts to show runtime status, request statistics, RPM/TPM, current concurrency, latency and usage quality; they do not recalculate business quota.
- Short-window RPS/RPM/concurrency limits may be server reference plugins or application policies; production distributed limits must not be hard-coded in default server.
- Five-hour, daily, weekly and monthly quotas should primarily be owned by the application or external policy service; Synax server may provide adapters, examples and safe metadata display at most.
- For sub2api-like charts, server may provide operational statistics and line-chart data from gateway events; balance, plans, charges and cost explanations still come from the application ledger.

---

## Milestone Slicing

**P0.5: Pure gateway contract foundation**

- Structured `PolicyDecision` covering allow, deny, throttle, quota exceeded, capacity exceeded, candidate filtering and annotations.
- `ResourceLease` or `ExecutionGuard` contract for request, attempt and stream acquire, release and finalize, without a built-in store.
- `UsageFact` and `UsageQuality` contracts recording provider usage, mappings, estimates and unknown states.
- Caller identity envelope carrying authenticated identity from server/endpoint or application into core.
- Gateway rejection result allowing endpoints to translate policy rejection into protocol errors.

**P1: Optional server-side gateway operations**

- Local management auth, trusted identity adapter and caller resolver as server hosting capabilities.
- In-memory request-level RPS, RPM and concurrent request limits as a development/single-node reference plugin only; production distributed limits require server plugins, external services or applications.
- Candidate filtering and capacity status by provider/group/model/endpoint/caller.
- Usage fact aggregation API for CLI/web request counts, token facts and data quality.

**P1.5: External policy integration**

- External policy/limit/quota adapter for applications or independent services to own five-hour, daily, weekly and monthly quotas.
- Plugin protocol for token preflight estimation, reservation and settlement without implementing a ledger in core.
- Response/result hook for non-streaming response handling and stream observation.
- Controlled short-circuit for cache hits, maintenance mode and mock responses.
- Provider health probe and circuit breaker signals.
- Web/CLI display of limit, quota, lease and health status and reasons.

P0.5 should not introduce Redis, databases, price lists or concrete quota storage. P1 may provide an in-memory reference plugin for local validation, but not as the default production ledger. After P1.5, long-term quotas, billing and plans should primarily be external policy adapters, server plugins or application concerns rather than core concerns. If a server helper starts assuming product users, subscription plans or billing models, move it out of default server into an example plugin or application integration.

---

## Actors

- A1. **HTTP gateway caller:** Calls models through endpoints and wants clear rate-limit, quota or authentication errors.
- A2. **Core library user:** Embeds `@synax-ai/core` and wants the same policy, lease and recorder semantics.
- A3. **Synax administrator:** Configures API keys, users, groups, providers, quotas, concurrency and window policies.
- A4. **Policy plugin author:** Implements authorization, rate limits, quotas, circuit breaking and candidate filtering.
- A5. **Endpoint plugin author:** Handles authentication, protocol error translation, response formats and passthrough ingress.
- A6. **Operations and billing user:** Views quota consumption, remaining quota, reset times, limit reasons and usage data quality.
- A7. **Calling application owner:** Owns product users, tenants, plans, billing and enterprise permissions and wants Synax to provide only gateway capabilities and policy integration boundaries.

---

## Requirements

**Policy and rejection semantics**

- R1. `PolicyDecision` must structurally express allow, deny, throttle, quota exceeded, capacity exceeded and candidate filtering.
- R2. Each non-allow decision must carry applicable reason, policy id, scope, retry-after, reset time, limit, used and remaining fields.
- R3. Policy may filter provider/model candidates; dispatcher must continue with remaining candidates when any remain.
- R4. If policy or capacity filters every candidate, core must produce a diagnostic rejection rather than disguising it as provider execution failure.
- R5. Policy rejection must be recorded as a request-level fact without producing provider attempt events.
- R6. Policy annotations must reach request context, recorder events and endpoint-disclosable metadata, with sensitive fields redacted.

**Caller identity and authentication boundary**

- R7. Server/endpoint or application must be able to resolve API key, JWT, OAuth, mTLS, trusted header or external authentication into `CallerIdentity`.
- R8. Core must not validate HTTP tokens, read user databases or bind to a specific authentication protocol; it consumes caller id, source, tenant, key id and safe metadata only.
- R9. Caller identity must be available before policy, limit, quota and recorder; otherwise relevant policies must fail closed or explicitly downgrade to unknown caller.
- R10. Remote management, telemetry, quota and runtime control APIs must remain local-only by default; remote exposure requires explicit authentication and authorization.

**Resource lease and execution protection**

- R11. Core must provide acquire/release/finalize hooks at request, attempt and stream boundaries.
- R12. Resource lease must be able to reject, wait or return capacity exceeded during acquire, without relying on after-the-fact events to block execution.
- R13. Request concurrency slots must be released on success, failure, rejection, cancellation, timeout and stream disconnection.
- R14. Attempt concurrency slots must be acquired before provider execution and released on attempt success, failure or cancellation.
- R15. Stream leases must cover the entire stream lifecycle; client disconnection, generator throw and provider stream failure must all trigger release.
- R16. Core must release concurrency resources through reliable boundaries; recorder events may support observation and asynchronous settlement but cannot be the only release mechanism.
- R17. Resource lease implementation and storage belong to server/plugins or applications; core should not embed semaphores, Redis, databases or cross-process lease algorithms.
- R18. External lease stores must support lease timeout or equivalent recovery to prevent permanent slot occupation after process crashes.

**Rate limits, concurrency and quota**

- R19. Core must let external policies express requests per second/minute, tokens per minute, concurrent requests, streams and provider attempts.
- R20. Server/plugins or applications may implement five-hour, daily, weekly and monthly quotas and own rolling/calendar window and time-zone semantics.
- R21. External limit scopes should use core-provided global, caller, API key, tenant, endpoint, group, model, provider and provider/model context.
- R22. Core usage facts must express available input, output, total, cache read, cache write and cost measurements without interpreting plans, charges or bills.
- R23. Token preflight estimation, reservation and rejection policy belong to server/plugins or applications; core supplies input facts, model context and a structured rejection channel.
- R24. Postflight settlement belongs to external policy; core must prioritize retaining actual usage and expose estimated, unknown, mapped and disputed states unchanged.
- R25. Multi-attempt requests must expose usage facts per attempt so external policies decide whether failed attempts count toward cost or quota.
- R26. Long-window quota and short-window rate limits may both be enforced externally; core and endpoint must display the strictest reason and all blocking windows.
- R27. Provider capacity exhaustion should primarily filter candidates; reject the whole request only when no candidate is available.

**Response and result processing**

- R28. Core or SDK must provide response/result hooks for moderation, redaction, metadata injection, unified errors and usage correction.
- R29. Hooks must distinguish observers and mutators; a mutator changing response semantics must disable same-format passthrough or mark passthrough downgrade.
- R30. Streaming responses must support at least observer hooks; mutating stream hooks may follow later but must not break first-token or usage observation.
- R31. Policy rejection need not depend on response hooks; endpoints may directly translate structured rejection into protocol errors.
- R32. Different endpoint protocols must translate deny, throttle, quota exceeded and capacity exceeded into their respective error formats while retaining request id.

**Short-circuit and cache**

- R33. Core should provide controlled short-circuit semantics allowing plugins to return before provider execution while still emitting request/end, usage quality and resolved metadata.
- R34. Controlled short-circuit must preserve policy, caller, lifecycle, recorder and telemetry and must not bypass the gateway control plane.
- R35. Cache hits, maintenance responses, mock responses and static fallbacks must use the same short-circuit semantics rather than separate hooks.
- R36. Short-circuit results must identify execution mode or result source so server/web does not mistake cached responses for provider responses.

**Health, capacity and circuit breaking**

- R37. Provider health probes should be optional provider capabilities or server/plugin policies for actively checking availability, quota balance, provider rate-limit recovery and circuit recovery.
- R38. Circuit breakers must be state machines, not conflated with ordinary rate counters.
- R39. Health, capacity and circuit state may influence policy candidate filtering, but dispatchers should not maintain them.
- R40. Health and circuit state must reach gateway status or telemetry for CLI/web to show degraded, unhealthy, cooldown and recovery.

**Observability and UI support**

- R41. Limits, quota, lease acquire/release, external settlement and policy rejection must produce queryable fact events or operation logs.
- R42. Limit/quota events must not contain prompt bodies, Authorization headers, provider keys or unredacted caller secrets.
- R43. Server analytics must show request count, RPM, TPM, current concurrency and usage data quality; consumption, remaining quota and reset time may come from optional server plugins or application APIs.
- R44. CLI/web must distinguish authorization denial, rate limits, insufficient long-term quota, full concurrency, insufficient provider capacity and open circuits.
- R45. Unknown, estimated, mapped, exact and disputed usage must not be silently combined in quota or billing displays.

**Package boundaries**

- R46. `@synax-ai/sdk` should carry public types for policy decision, caller identity, resource lease, rejection result, usage fact, response hook, short-circuit and limit event.
- R47. `@synax-ai/core` should carry pipeline boundaries, reliable acquire/release/finalize calls, usage facts, lightweight events and library API.
- R48. `@synax-ai/server` should carry optional auth integration, limit store, quota plugin, lease store, persistence, management API and aggregation queries.
- R49. `@synax-ai/web` and `@synax-ai/cli` should consume server APIs to display status, without rebuilding quota or limit logic.
- R50. Provider, endpoint, policy, resource lease, response hook, recorder and health probe should compose as plugins; core must not mandate one high-availability or rate-limit policy.
- R51. Applications must be able to take over auth, quota, billing and tenant policy without forking core or bypassing gateway execution.
- R52. Capabilities requiring product users, tenants, plans, balances, invoices, organization permissions or enterprise SSO must not become hard dependencies of core or default server.
- R53. Server limit/quota helpers must be marked replaceable gateway plugins or reference implementations, not default production policy or the sole authoritative ledger.
- R54. Application policy must integrate through `PolicyHook`, `ResourceLeaseHook`, `ResponseHook` and recorder facts without changing core.

---

## Key Flows

- F1. **Authenticated endpoint request**
  - **Trigger:** A1 sends a request through an HTTP endpoint.
  - **Actors:** A1, A5, A7, A4
  - **Steps:** Endpoint or application resolves the token or upstream identity into `CallerIdentity`, then passes the request envelope to core policy.
  - **Outcome:** Policy and quota can decide by caller, tenant or key without core knowing the authentication protocol.

- F2. **Rate limit rejection**
  - **Trigger:** A caller exceeds RPS or RPM.
  - **Actors:** A1, A4, A6
  - **Steps:** Policy preflight returns throttle, core records request rejection and endpoint returns a protocol error and retry-after.
  - **Outcome:** No provider attempt or provider token consumption occurs, and CLI/web can show the limit reason.

- F3. **Concurrency lease**
  - **Trigger:** A request enters the executable stage.
  - **Actors:** A1, A4
  - **Steps:** Resource lease acquires a request slot; core reliably releases it on completion, failure, cancellation or stream disconnection.
  - **Outcome:** Slots do not leak due to recorder failure or provider error.

- F4. **Provider capacity filtering**
  - **Trigger:** A group provider reaches a concurrency, TPM or circuit limit.
  - **Actors:** A4, A5
  - **Steps:** Policy filters unavailable provider candidates; dispatcher continues failover or race with the remainder.
  - **Outcome:** High availability can avoid limited providers and reject only when all candidates are unavailable.

- F5. **Quota reserve and settlement**
  - **Trigger:** A caller uses a group with five-hour, daily, weekly or monthly token quota.
  - **Actors:** A1, A4, A6, A7
  - **Steps:** External policy preflights estimated usage; server plugin or application quota ledger reserves quota; after completion it settles using core usage facts.
  - **Outcome:** A large request does not incur provider cost before an over-quota decision, and business quota logic remains outside core.

- F6. **Response processing**
  - **Trigger:** A provider returns a response or a stream completes.
  - **Actors:** A4, A5
  - **Steps:** A response hook observes or modifies the result; semantic changes mark passthrough downgrade; recorder records final metadata.
  - **Outcome:** Moderation, redaction and usage correction do not misuse recorder or dispatcher.

- F7. **Controlled short-circuit**
  - **Trigger:** A cache hit, maintenance mode or mock response applies.
  - **Actors:** A4, A6
  - **Steps:** A plugin returns a short-circuit result before provider execution; core still records request/end, source, usage quality and policy facts.
  - **Outcome:** Cache and degradation do not require rewriting dispatcher or bypass the control plane.

---

## Conceptual Flow

```mermaid
flowchart TB
  Request["Endpoint or core invocation"] --> Caller["Resolve caller identity"]
  Caller --> Policy["Policy preflight decision"]
  Policy -->|deny or throttle| Reject["Structured rejection result"]
  Policy -->|candidate filter| Candidates["Filtered candidates"]
  Candidates --> Lease["Acquire request lease"]
  Lease --> Enhance["Enhancer"]
  Enhance --> Dispatch["Dispatcher"]
  Dispatch --> AttemptLease["Acquire attempt lease"]
  AttemptLease --> Execute["Provider execution or short-circuit"]
  Execute --> ResponseHook["Response or result hook"]
  ResponseHook --> Usage["Emit usage facts"]
  Usage --> Release["Release request and attempt leases"]
  Release --> Events["Recorder events and operation logs"]
  Events --> External["Optional server or app settlement"]
```

---

## Acceptance Examples

- AE1. **Covers R1-R6.** When a caller without access to group `coding` enters policy, core records a denied request and starts no provider attempt.
- AE2. **Covers R11-R18.** When request concurrency is full and a new request enters execution, resource acquire may reject or wait before provider execution; every acquired slot is released on timeout or cancellation.
- AE3. **Covers R19-R27.** When `openai` exceeds provider TPM but `anthropic` in the same group is available, policy filters `openai` and dispatcher can continue with `anthropic`.
- AE4. **Covers R20-R26.** When an application has five-hour, daily, weekly and monthly token quotas and a large request would exceed the five-hour quota, external policy rejects before provider execution and Synax displays its reset time.
- AE5. **Covers R22-R25.** When output tokens cannot be known before execution, external quota policy can reserve using a configured estimator and settle after core emits actual or estimated usage facts.
- AE6. **Covers R28-R32.** When response moderation modifies content, the response hook marks passthrough disabled or downgraded.
- AE7. **Covers R33-R36.** When a cache plugin returns a cached response and short-circuits the request, recorder still emits request facts with result source and no provider attempt occurs.
- AE8. **Covers R37-R40.** When a provider is in circuit cooldown and group dispatch starts, policy filters it and status explains the cooldown.
- AE9. **Covers R41-R45.** When a provider omits usage totals and usage is estimated, quota and analytics displays must label it estimated rather than exact.
- AE10. **Covers R46-R50.** When an application imports only `@synax-ai/core` without server, it can still configure in-memory policy and resource leases and use the same pipeline.

---

## Success Criteria

- A planner can implement rate limits, concurrency and quota without inventing whether state belongs in core, server or the calling application.
- Core remains storage-free and HTTP-free while still offering reliable request, attempt and stream boundaries.
- Endpoint plugins can return protocol-appropriate limit and quota errors without reimplementing policy logic.
- Dispatcher plugins remain focused on execution strategy and do not need to learn quota, lease or response processing internals.
- CLI/web can explain why a request was rejected: auth, rate, quota, capacity, circuit or provider health.
- Token facts stay honest when usage is exact, mapped, estimated, unknown or disputed, and business quota behavior can live outside Synax.
- A product application can own tenant, subscription, billing and long-window quota logic while using Synax only as the model gateway execution layer.
- A server plugin can be removed or replaced without changing core request routing, provider execution, or SDK contracts.

---

## Scope Boundaries

**In scope**

- Necessary extension contracts for policy, caller identity, resource lease, response processing, short-circuit and health/capacity.
- Gateway-visible semantics for RPS, RPM, TPM, request concurrency, stream concurrency, provider attempt concurrency and long-window quota rejections.
- Usage facts and data quality required for external token policy.
- Boundaries between core, server, endpoint plugins, policy plugins, resource lease implementations, calling applications, CLI and web.

**Deferred for later**

- Concrete Redis, database or external quota service schema.
- Exact API response JSON shape for every endpoint protocol.
- Full billing, model price table, subscription package and invoice reporting.
- Concrete five-hour, daily, weekly and monthly quota implementation; if examples are needed, use a separate reference plugin or external policy adapter rather than a default server ledger.
- Distributed lock algorithm selection and store-specific lease implementation.
- UI screen layout for quota dashboards and limit configuration.
- Open capability registry for future non-language capabilities.

**Outside this product identity**

- A core package that stores quota windows or owns Redis/database clients.
- A core package that owns product users, tenants, subscriptions, price tables or billing semantics.
- A dispatcher interface that requires every dispatcher to implement limit release and quota settlement.
- A cache feature hardcoded into core instead of a general short-circuit semantic.
- A single built-in high-availability or rate-limit policy that all users must use.
- Usage totals that hide estimated, unknown or disputed fields.

---

## Dependencies and Assumptions

- `docs/brainstorms/2026-06-12-synax-gateway-kernel-requirements.md` remains the parent gateway-kernel contract.
- Current `PolicyHook` and recorder contracts are useful but too narrow for limits and response processing.
- Server analytics already consumes gateway events, but business quota may need external preflight reservation as well as postflight facts.
- Some deployments will be single-process and can use memory stores; production deployments may require Redis or external services.
- Caller identity must be stable before quota and per-user limits can be trustworthy.
- Provider usage can be incomplete, delayed or vendor-specific; external quota policy must make configured choices for unknown and estimated usage.

---

## Placement Decisions and Open Questions

**Decided**

- PD1. Default server does not own five-hour, daily, weekly or monthly quota ledgers; applications, external policy services or non-default reference plugins implement them.
- PD2. Server may provide single-node in-memory RPS/RPM/concurrency helpers for local development, demonstrations or reference policy, not production distributed rate limiting.
- PD3. Server analytics may provide chart data for request count, RPM, TPM, current concurrency, latency and usage quality; it does not derive business balances, charges, plans or cost corrections.
- PD4. When provider token values are wrong, core/server do not silently replace them with a supposedly correct billing value; core retains raw/standard/quality/disputed facts and application policy decides what to use.

**To resolve during planning**

- OQ1. How should endpoint plugins format throttle and quota errors for OpenAI-compatible, Responses and Anthropic protocols?
- OQ2. How should stream cancellation remain consistently observable across runtimes?
- OQ3. Which provider health signals should come from active probes and which from attempt events?
- OQ4. If a reference limit/quota plugin is provided later, should it live in a separate plugin package, server examples or a plugin-kit template?

---

## Sources and Research

- `docs/brainstorms/2026-06-12-synax-gateway-kernel-requirements.md`
- `docs/plans/2026-06-12-002-feat-gateway-operations-analytics-plan.md`
- `packages/sdk/src/gateway/types.ts`
- `packages/core/src/dispatcher-runner.ts`
- `packages/core/src/default-dispatcher.ts`
- `packages/server/src/analytics.ts`
- `packages/server/src/security.ts`
