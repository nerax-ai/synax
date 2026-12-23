# @synax-ai/core

Synax gateway kernel. It provides in-process model routing, group-first model discovery, dispatch hooks, recorder events, runtime status projection, and same-format passthrough decisions without depending on the HTTP server or persistence layer.

## Install

```bash
npm install @synax-ai/core
```

## Quick Start

```ts
import { Synax } from '@synax-ai/core';
import type { Provider } from '@synax-ai/sdk';

const provider: Provider = {
  id: 'openai',
  name: 'OpenAI',
  language: {
    async generate(request) {
      return {
        id: 'response-1',
        created: Date.now(),
        model: request.model,
        choices: [{ index: 0, message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }, finishReason: 'stop' }],
      };
    },
    async *stream() {},
    async models() {
      return [{ id: 'gpt-4o', name: 'GPT-4o', type: 'language', limits: { context: 128000, output: 16384 } }];
    },
  },
};

const synax = new Synax({
  providers: [provider],
  groups: [
    {
      id: 'chat',
      members: [{ id: 'fast', provider: 'openai', model: 'gpt-4o' }],
    },
  ],
});

const response = await synax.language.generate({
  model: 'chat/fast',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
});

await synax.close();
```

This Provider is an in-memory example, not an authenticated upstream connection. Any external resources owned by a directly supplied Provider remain the caller's responsibility.

## Model Routing

Groups are the primary public model names. A request with `model: "chat"` lets the dispatcher choose among the group members. A request with `model: "chat/fast"` selects a concrete group member by `id`, `alias`, `model`, or `default`.

If more than one group member matches a concrete `group/model` identity, core fails before provider execution. Configure unique `id` or `alias` values when two providers expose the same native model name.

```ts
synax.addGroup({
  id: 'coding',
  members: [
    { id: 'sonnet', provider: 'anthropic', model: 'claude-3-5-sonnet' },
    { id: 'gpt4', provider: 'openai', model: 'gpt-4o' },
  ],
});

synax.listModelCatalog();
// [
//   { id: 'coding', kind: 'group', ... },
//   { id: 'coding/sonnet', kind: 'model', ... },
//   { id: 'coding/gpt4', kind: 'model', ... }
// ]
```

## Dispatch Pipeline

Core keeps the pipeline lean and in-process:

- Policies can reject requests, filter candidates, set annotations, or adjust passthrough mode.
- Policies can also return structured `deny`, `throttle`, `quota_exceeded`, or `capacity_exceeded` decisions; these are recorded as gateway rejections, not provider failures.
- Resource lease hooks can wrap request and attempt lifecycles, but core does not implement counters, quota windows, Redis, databases, or billing.
- Response hooks can observe or mutate final non-stream results; mutating hooks mark passthrough as downgraded for that request.
- Short-circuit results can return cache, maintenance, mock, or fallback responses before provider execution while preserving request facts.
- Enhancers can return a prepared request and mark semantic mutation.
- Dispatchers own provider order, retry, failover, and execution.
- Recorders receive request and attempt facts for both normal and streaming calls.

Recorder failures are logged and do not fail the model request.

Token usage in core is factual only. Core records provider usage, standardized usage, and data quality; quota, cost, pricing, subscriptions, and long-window settlement belong in server plugins or the calling application.

## Boundary

Core is the reusable model-gateway kernel. It owns contracts that every execution path needs: routing, policy decisions, typed gateway rejections, request/attempt/stream lifecycle boundaries, passthrough decisions, short-circuit semantics, response hooks, usage facts, and status projection.

Core deliberately does not own product users, tenant membership, OAuth/JWT/API-key verification, Redis/database counters, quota windows, pricing, billing, dashboards, or distributed lease algorithms. Applications and server plugins can implement those policies by supplying hooks and by consuming recorder facts.

## Plugin Host Boundary

The current generation, Effect, request-lease and configuration rules are consolidated in [Runtime lifecycle and configuration updates](https://github.com/nerax-ai/synax) (`docs/runtime-lifecycle.md` in the repository). The older root tracking/update documents are historical redirects, not alternative supported protocols.

Core consumes one explicitly injected Nerax `PluginRegistry`; it never uses a singleton. The Server or embedded Host owns the production Registry and exposes online administration. Core resolves canonical contribution references through generation-guarded leases and owns Provider, Dispatcher, Endpoint, and API product scopes independently from plugin runtime scopes.

Same-generation configuration replacement is make-before-break: a validated candidate becomes authoritative before the previous value closes. Plugin-generation refresh, disable, uninstall, policy loss, or shutdown revokes and closes the old Host scope before reconstruction. Cleanup failures keep the authoritative state explicit and expose a retry handle instead of resurrecting the previous generation.

Sensitive configuration is authorized before construction. Durable plugin configuration contains scoped secret references rather than raw values; hydration occurs only inside the authorized Host candidate path.

Token fields in core are facts, not a ledger. When provider usage is missing or inconsistent, core preserves the raw value and marks the standardized field as exact, mapped, estimated, unknown, or disputed. The caller's application decides how those facts affect quota and billing.

## Runtime Status

`Synax` exposes status projection methods:

```ts
synax.getRuntimeStatus();
synax.listProviderStatuses();
synax.listGroupStatuses();
synax.listDispatcherStatuses();
```

Status separates lifecycle, operation phase, health, config state, and display state. Server and UI layers can use this without storing metrics in core.

## Passthrough

`evaluatePassthrough()` implements the P0 same-format decision contract:

- `never` always normalizes.
- `auto` uses passthrough only when endpoint and provider protocols match, observer support exists, and no semantic mutation occurred.
- `require` fails before provider execution when passthrough cannot be honored.

Core records the chosen execution mode, but protocol-specific HTTP fast paths belong in endpoint/provider plugins.

## Exports

```ts
export { Synax, DispatcherRunner, DefaultDispatcher, evaluatePassthrough };
export { resolveModel, listModels, listModelCatalog };
export type { SynaxConfig, ExtendedDispatcherConfig, ResolvedGroup };
```
