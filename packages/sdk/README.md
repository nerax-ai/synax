# @synax-ai/sdk

Public TypeScript contracts for Synax providers, groups, dispatchers, endpoints, protocol payloads, gateway lifecycle, recorder events, passthrough metadata, and shared utilities.

## Install

```bash
npm install @synax-ai/sdk
```

## Package Boundary

`@synax-ai/sdk` contains types and small shared utilities only. It does not import `@synax-ai/core`, `@synax-ai/server`, or any storage implementation, so plugins and applications can depend on it without pulling in the gateway runtime.

## Core Contracts

### Provider

```ts
import type { Provider } from '@synax-ai/sdk';

const provider: Provider = {
  id: 'openai',
  name: 'OpenAI',
  protocols: {
    protocols: [{ id: 'openai.chat-completions', capability: 'language' }],
    passthrough: {
      'openai.chat-completions': {
        request: true,
        response: true,
        observers: { timing: true, rawUsage: true, status: true },
      },
    },
  },
  passthrough: {
    execute: async (request) => ({ protocol: request.protocol, body: {} }),
  },
  language: {
    generate: async (request) => ({ id: '1', created: Date.now(), model: request.model, choices: [] }),
    stream: async function* () {},
    models: async () => [],
  },
};
```

### GroupConfig

```ts
import type { GroupConfig } from '@synax-ai/sdk';

const group: GroupConfig = {
  id: 'coding',
  members: [
    { id: 'sonnet', provider: 'anthropic', model: 'claude-3-5-sonnet' },
    { alias: 'gpt4', provider: 'openai', model: 'gpt-4o' },
  ],
};
```

`id` and `alias` are stable public identities for `group/model` precision routing. Provider-native `model` remains the execution model sent to the provider.

### Dispatcher

```ts
import type { Dispatcher } from '@synax-ai/sdk';

const dispatcher: Dispatcher = {
  name: 'first-healthy',
  async dispatch(context, candidates, execute) {
    for (const candidate of candidates) {
      try {
        return await execute(candidate.provider, candidate.modelId ?? '');
      } catch {
        continue;
      }
    }
    throw new Error('All candidates failed');
  },
  async *dispatchStream(context, candidates, execute) {
    for (const candidate of candidates) {
      try {
        yield* execute(candidate.provider, candidate.modelId ?? '');
        return;
      } catch {
        continue;
      }
    }
    throw new Error('All candidates failed');
  },
};
```

`DispatcherContext` includes request ID, group/model facts, caller identity, passthrough mode, execution mode, logger, and an `emit()` callback for attempt events.

## Gateway Types

The `gateway` export includes:

- `ProtocolDescriptor`, `ProviderProtocolCapabilities`, `EndpointProtocolCapabilities`
- `PassthroughMode`, `ExecutionMode`, `PassthroughEvaluation`
- `PolicyHook`, `EnhancerHook`, `ResourceLeaseHook`, `ResponseHook`, `Recorder`, `GatewayEvent`
- `GatewayRejection`, `GatewayRejectionError`, `ShortCircuitResult`
- `CallerIdentity`, `GatewayAuthorizationConfig`, `GatewayAccessRule`
- `ProtocolPassthroughExecutor`, `ProtocolPassthroughRequest`, `ProtocolPassthroughResponse`
- `GatewayStatus` and lifecycle/status unions
- `ModelCatalogEntry`
- `StandardUsage` with explicit usage value sources

These contracts let core stay small while server/web/CLI layers can build persistence, charts, quota policy, and UI progress views on top.

Policy decisions allow execution by returning `undefined` or a decision without `rejection`. Denials use only `rejection: { kind, reason, ... }`, with `kind` set to `deny`, `throttle`, `quota_exceeded`, or `capacity_exceeded`. Flat rejection fields and `PolicyDecisionKind` have been removed. Candidate filtering, passthrough mode, and safe annotations remain available.

`EndpointRouter` is the server's typed Hono `get`/`post` registration surface. Handlers infer request/context and status types. `EndpointContext`, providers and core expose only the implemented `language` capability; language messages still support image, audio, video and other file parts. Empty standalone embedding/image/speech/video clients and capability interfaces are removed.

Statistics use `Recorder` and the existing server analytics pipeline; there is no separate `Metrics` injection interface. The SDK only defines the contracts; storage, counters, long-window quota, billing, and product tenant models are external concerns.

## Control-Plane Boundary

`ResourceLeaseHook` wraps requests/streams/attempts; it is not Nerax's generation-bound `ContributionLease`. Host-owned `EffectScope` handles contribution instance resources. See [Runtime lifecycle and configuration updates](https://github.com/nerax-ai/synax) (`docs/runtime-lifecycle.md` in the repository) for their separate ownership and cleanup boundaries.

Use SDK contracts to connect external control systems to the gateway without making core or server own the business model:

- `CallerIdentity` carries an already-resolved caller; it does not validate JWT, OAuth, SSO, API keys, or user databases.
- `PolicyHook` decides allow/deny/throttle/quota/capacity and can filter candidates before provider execution.
- `ResourceLeaseHook` guards request, attempt, and stream resources with reliable acquire/release/finalize calls, while the lease store remains external.
- `ResponseHook` observes or mutates final results and can mark passthrough downgrade when semantics change.
- `StandardUsage` and gateway events preserve raw and normalized token facts with quality, so applications can make their own quota, correction, and billing decisions.

Server packages may provide optional local helpers, but production identity, tenant policy, long-window quota, distributed limits, and billing ledgers should integrate through these contracts instead of being embedded in core.

## Plugin Administration Contract

The SDK defines serializable `PluginAdminAction`, context, result, snapshot, descriptor, operation, event, lock, error, subscription, and `PluginAdminService` contracts. DTOs contain no runtime factories, scopes, handles, or functions and survive JSON and `structuredClone` round trips.

Online CLI, Web, agent, and remote clients use the same service owned by the Server or embedded Host. Trusted authentication maps callers to `plugins.inspect`, `plugins.observe`, and `plugins.manage`; client-supplied principals or grants have no authority. The shared HTTP/SSE client preserves revision, epoch, operation, conflict, error, cursor, and gap semantics across adapters.

Plugin authors use `SynaxPluginContext` and `ctx.bind()` for executable bindings. Contribution metadata and schemas belong in Manifest descriptors, and Host configuration uses canonical references such as `@synax-ai/provider-openai-chat/openai-chat`.

## Redaction

```ts
import { redactSecrets } from '@synax-ai/sdk';

redactSecrets({
  apiKey: 'sk-test',
  nested: { authorization: 'Bearer token' },
});
// { apiKey: '[REDACTED]', nested: { authorization: '[REDACTED]' } }
```

The helper is defensive and non-mutating. It is intended for config/status/log boundaries, not as a full secrets manager.

## Exports

```ts
export * from './common';
export * from './protocol';
export * from './provider';
export * from './group';
export * from './dispatcher';
export * from './error';
export * from './endpoint';
export * from './gateway';
```
