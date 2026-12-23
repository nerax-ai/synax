---
date: 2026-06-12
topic: synax-gateway-kernel
focus: Group-first AI gateway architecture, high availability, usage statistics, context enhancement, package boundaries and same-format passthrough
mode: repo-grounded
---

# Ideation: Synax gateway kernel

## Background evidence

Synax already has the right core intuition: callers can pass only a group id, or `group/model` when they need to select a specific model. `packages/core/src/model-resolver.ts` already supports both forms, and `packages/core/src/dispatcher-runner.ts:40` turns the resolution into candidate providers and a dispatcher call. The problem is that the implementation currently resembles a dispatch path rather than a complete, stable, reusable AI gateway kernel.

The main gaps are structural. `packages/core/src/synax.ts:53` holds providers, groups, dispatchers, clients, the plugin registry and runtime changes, but has no lifecycle state, remove method, request tracking or health-check contract. `packages/core/src/dispatcher-runner.ts:47` creates a request context but merely passes a `Metrics` object along; metrics in `packages/sdk/src/common/types.ts:5` cover only provider-level latency, error rate and health, without token attribution, attempt events, user/group dimensions or a persistable trace model. `packages/core/src/default-dispatcher.ts:15` implements sequential failover but records no attempts, latency, token usage or health signals.

Server and CLI are useful but have moved ahead of core contracts. `packages/server/src/server.ts:42` creates a Hono app and exposes unauthenticated configuration modification APIs; add/update change configuration and runtime together, while delete reports that a restart is needed. Endpoint plugins mount only at startup in `packages/server/src/server.ts:127`, so server configuration and runtime can easily diverge. `packages/cli/src/commands/start.ts` starts the service through import side effects and `process.env.PORT`, resembling a local convenience script rather than a clean deployment/control entry point.

Documentation also gets ahead of implementation. `packages/core/README.md` describes `language.chat`, `embedding.create`, `image.generate`, `speech.create` and `video.generate`, but the code actually has only `language.generate/stream`, and non-language clients are mostly empty shells. `AUTO_TRACKING.md` and `GRACEFUL_UPDATE.md` describe acquire/release and graceful updates, but the current `Synax` class has no such APIs.

External references support this direction. LiteLLM builds gateway capabilities around model groups, routing, load balancing and fallback, close to Synax's group/dispatcher layering. Vercel AI Gateway emphasizes a unified cross-provider interface, observability, provider ordering, fallback, user/tags usage tracking and provider timeout. AI SDK middleware designs request enhancement as an independent layer rather than binding it to a model provider. The OpenAI Responses API has a rich tools and metadata surface that directly affects the boundaries of Codex tool injection and same-format passthrough.

## Dimensions

- Core product contract
- Runtime reliability and observability
- Protocol pipeline and plugin roles
- Package structure and deployment boundaries
- Operations experience for server, cli and web

## Candidate directions

### 1. Freeze the group-first gateway call contract first

**Description:** When stabilizing the core API, explicitly specify that callers use `model: "<group>"` by default and use `model: "<group>/<model>"` only when intentionally selecting a specific model within a group. Response metadata should always expose group, provider, actual model, dispatcher, request id and attempt summary, so callers need not care about the concrete model by default while retaining auditability.

**Dimension:** Core product contract

**Evidence:** `direct:` `packages/core/src/model-resolver.ts` already supports group and `group/model`, and `packages/core/src/dispatcher-runner.ts:40` already dispatches based on group. The user goal explicitly states that users normally need not care about the specific model, but can use the model within the group when they do.

**Value:** This underpins every subsequent capability. A later API change would repeatedly force server endpoints, plugins, web configuration and downstream users to refactor. Freezing it first makes high availability, strict routing, precise model selection and local gateway use strategies on the same naming rule.

**Cost:** Naming, response metadata and error semantics need early decisions. Later changes should be treated as breaking.

**Confidence:** 95%

**Complexity:** Medium

### 2. Make `core` a request pipeline instead of a dispatcher wrapper

**Description:** Define a first-class request pipeline: endpoint/protocol adapter -> auth/policy hooks -> context enhancers -> standard internal request or raw protocol request -> dispatcher candidate selection -> provider execution (standard conversion or same-format passthrough data plane) -> recorder -> response mapper. `Synax` composes the kernel, with providers, endpoints, dispatchers, enhancers and recorders inserted at explicit stages.

**Dimension:** Protocol pipeline and plugin roles

**Evidence:** `direct:` The current `LanguageClient` calls `DispatcherRunner` directly and provider execution is embedded in `packages/core/src/clients/language-client.ts`. Endpoint plugins are mounted by `packages/server/src/server.ts:127`, scattering request conversion and runtime behavior across packages. `external:` AI SDK middleware explicitly makes model-call enhancement a model-independent interception layer.

**Value:** Context enhancement, logging, same-format passthrough, token statistics and high availability all need stable execution points. A pipeline lets core be a gateway kernel reusable by libraries and server endpoints, instead of requiring each endpoint plugin to reimplement control flow.

**Cost:** This is API design, not a small patch. A restrained but expressive set of extension interfaces must be designed first.

**Confidence:** 90%

**Complexity:** High

### 3. Place token usage and request statistics at the core dispatch boundary

**Description:** Replace the current narrow `Metrics` with request and attempt recorders. Dimensions should include request id, caller/user/tags, group, requested model, actual provider/model, capability, endpoint protocol, dispatcher, latency, success/failure, normalized usage, raw provider usage and same-format passthrough/normalized execution mode.

**Dimension:** Runtime reliability and observability

**Evidence:** `direct:` `packages/sdk/src/common/types.ts:5` defines latency/error/health metrics, but `packages/core/src/default-dispatcher.ts:15` records no results and has no implementation class. `packages/sdk/src/protocol/language/usage.ts` already defines structured language response token usage. `external:` Vercel AI Gateway exposes usage-tracking dimensions including user/tags; LiteLLM uses routing/load-balancing signals to improve reliability.

**Value:** Token statistics should not live only in server, or direct `@synax-ai/core` users lose them. They should not live only in provider plugins either, or the dispatcher and web dashboard cannot obtain consistent facts. Core is the right aggregation point: providers supply raw usage, core normalizes and records it, server persists/exposes it, and dispatchers consume rolling health signals.

**Cost:** Usage accuracy differs across providers. The design must distinguish exact provider returns, gateway estimates and local tokenizer estimates, and label confidence.

**Confidence:** 92%

**Complexity:** Medium

### 4. Add lifecycle and live status before expanding server/web

**Description:** Introduce explicit lifecycle states and events for providers, dispatchers, endpoints, enhancers and the Synax runtime: `created`, `loading`, `starting`, `running`, `degraded`, `stopping`, `stopped`, `destroyed`, together with operation events such as `installing`, `activating`, `health-checking` and `reconfiguring`. Logs/events should support subscriptions so CLI and future web UI can show startup, installation, plugin loading and precise failure causes.

**Dimension:** Runtime reliability and observability

**Evidence:** `direct:` `packages/core/src/synax.ts:53` has no lifecycle state or start/stop/health/destroy API. `packages/server/src/server.ts:68` and `packages/server/src/server.ts:93` cannot hot-delete runtime objects and only report that restart is needed. The user explicitly requested early API decisions and intermediate states and detailed log interfaces for UI progress.

**Value:** This is the highest-priority API stabilization after the group contract. Without lifecycle, web configuration is unreliable: the UI can save configuration but cannot honestly tell users whether a provider is loaded, healthy, starting, failed or draining.

**Cost:** Overly fine lifecycle modeling becomes complex. Keep the state enum small and stable and place detailed progress in events/logs instead of building an enormous state-machine enum.

**Confidence:** 93%

**Complexity:** High

### 5. Make same-format passthrough an explicit fast path, not the default

**Description:** Here passthrough does not bypass Synax to connect directly to the provider. When endpoint and provider protocols match, the request and response data plane passes through the provider adapter in its original format without protocol conversion. Routing, dispatcher, provider selection, auth, policy, lifecycle, attempt recording, health update, token/usage capture, redaction and logs must still traverse the complete control plane. Enable same-format passthrough only when protocols declare compatibility, the request needs no context-enhancement rewrite and policy allows raw forwarding. If the gateway must inject Codex tools or convert between Anthropic/OpenAI/Responses protocols, use a normalized or mutable pipeline.

**Dimension:** Protocol pipeline and plugin roles

**Evidence:** `direct:` Synax currently has provider and endpoint plugins but no protocol compatibility contract. `external:` OpenAI Responses supports tools, metadata and Responses-specific fields; same-protocol request/response passthrough benefits performance and fidelity, but is unsafe when tool injection or cross-protocol normalization is needed.

**Value:** Same-format passthrough is useful on same-protocol paths, especially OpenAI-compatible or Responses-compatible requests, reducing needless conversion while preserving provider-native behavior. It cannot bypass the Synax gateway; it skips only protocol conversion. The data plane may pass through unchanged while the control plane remains unified.

**Cost:** Requires protocol capability declarations and tests for allowed, prohibited and downgraded-to-mutation/normalization cases.

**Confidence:** 88%

**Complexity:** Medium

### 6. Split packages by responsibility, not convenience

**Description:** Keep `@synax-ai/sdk` as the contracts/types package; make `@synax-ai/core` the reusable gateway kernel; make `@synax-ai/server` responsible only for Hono deployment, runtime API and configuration service; make `@synax-ai/cli` the local control and server runner; add `@synax-ai/web` for administration, configuration and observability UI. Consider `@synax-ai/plugin-kit` only if plugin author helpers become heavy; avoid premature splitting otherwise.

**Dimension:** Package structure and deployment boundaries

**Evidence:** `direct:` The workspace currently has only `sdk`, `core`, `server` and `cli`. The user explicitly wants `core`, `server`, `cli` and `web` roles. `packages/server/src/server.ts:18` currently owns too much runtime composition, while `packages/cli/src/commands/start.ts` starts through side effects rather than calling server capabilities cleanly.

**Value:** This preserves the essential reuse story: other packages can import `core` directly for Synax gateway capabilities, while server/web/cli are deployment and operations interfaces. It also avoids contaminating the gateway kernel with web dependencies.

**Cost:** More package boundaries require stronger build/export discipline. Fix monorepo build and package exports before release.

**Confidence:** 90%

**Complexity:** Medium

### 7. Make build/export/test/docs correctness a release gate

**Description:** Before expanding features, make `build`, `typecheck`, `test`, package exports, CLI bin and README/API docs genuinely reliable. TypeScript errors, CJS/ESM export mismatches, missing CLI entry points, documentation claiming unimplemented clients and stale lifecycle docs should fail the release gate.

**Dimension:** Package structure and deployment boundaries

**Evidence:** `direct:` Package manifests currently mix `"type": "module"` with CJS/ESM-style exports; the `@synax-ai/cli` bin points to `./dist/cli.mjs`, and `packages/core/README.md` documents APIs that do not match the code. A prior audit also identified false-green builds and lint/test/typecheck failures as blockers.

**Value:** However good the architecture, the gateway is unusable if users cannot install, import, run or trust its documentation. Synax targets reusable gateway packages, so packaging correctness is product correctness.

**Cost:** Less exciting than lifecycle/pipeline work, but necessary before claiming API stability.

**Confidence:** 94%

**Complexity:** Medium

## Rejected directions

| # | Idea | Reason for rejection |
|---|------|----------|
| 1 | Hard-code high-availability strategy in core | Dispatchers should implement high availability; core supplies health, attempt recording, lifecycle and candidate execution primitives. |
| 2 | Put token statistics only in server | Direct `@synax-ai/core` users lose statistics and dispatchers lack consistent routing signals. |
| 3 | Enable same-format passthrough by default | Requests requiring context enhancement or cross-protocol normalization would skip conversion prematurely; protocol compatibility and policy must explicitly enable passthrough. |
| 4 | Build web administration first | The UI would depend on unstable lifecycle/config semantics and likely require rework after core API changes. |
| 5 | Complete all multimodal capabilities first | They are needed later, but the largest current risk is an unstable gateway kernel/API shape; multimodal work should reuse the final pipeline. |
| 6 | Make each endpoint plugin responsible for conversion, logs and statistics | Each plugin would become a small gateway, duplicating behavior inconsistently. |
| 7 | Make Synax a copy of AI SDK or LiteLLM | They validate the problem space, but Synax's distinctive value should be a plugin-native, group-first, locally reusable gateway kernel. |
