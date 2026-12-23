# Synax author contract simplification

## Policy: a single rejection object

```ts
import type { PolicyHook } from '@synax-ai/sdk';

const externalPolicy: PolicyHook = () => ({
  rejection: {
    kind: 'throttle',
    reason: 'minute limit exhausted',
    policyId: 'external-rpm',
    retryAfterMs: 1500,
    limit: 10,
    used: 10,
    remaining: 0,
  },
});
```

Remove `PolicyDecision.kind`, the flattened reason/policyId/scope/retryAfterMs/resetAt/limit/used/remaining/limits fields and `PolicyDecisionKind`. To allow a request, return `undefined` or a decision without rejection; candidate filtering, annotations, passthroughMode and shortCircuit are unchanged. Rejections must include kind and reason. The request ID is determined by the current call; quota snapshots and metadata are preserved unchanged. An unrebuilt JavaScript plugin that still returns flattened fields receives an explicit migration error before Provider execution; an old deny is not silently treated as allow.

The built-in `createAuthorizationPolicy` converts authorization denials to the same rejection contract; validation exceptions from direct calls to `authorizeGatewayRequest` remain `AuthorizationError`. Endpoints continue reading rejections through `GatewayRejectionError.rejection` and the SDK status mapping: deny=403, throttle/quota_exceeded=429, capacity_exceeded=503. Official Endpoint plugins own the actual HTTP `Retry-After` and stream termination; Core does not introduce a rate-limiting platform.

## Capabilities, statistics and routing

- Remove `Synax.embedding/image/speech/video`, corresponding empty client exports, EndpointContext fields, empty Provider capability interfaces and empty protocol modules. `CapabilityType` declares only language; bypassing types to call an unimplemented capability produces an explicit unsupported error. Existing image, audio, video and file parts in language messages remain unchanged.
- Remove Metrics and the empty SynaxConfig/DispatcherContext/runner injection chain. Recorder and Server analytics retain their existing implementations.
- `Endpoint.registerRoutes` and `ApiPlugin.registerRoutes` accept `EndpointRouter`, Hono's get/post registration type. Official plugins should remove any annotations from app/c so request JSON, Context and HTTP status are inferred. Hono is a resolvable SDK type dependency; SDK adds no runtime import.
- Passthrough and the separate Web package remain. The Web browser bundle must not load Hono, Server, Core or storage host runtimes. SDK ID/schema validation and authorization errors import only `@nerax-ai/plugin/contracts` at runtime; it reuses the implementation from the Nerax root entry point without copying validation logic or error classes. Other host types remain type-only imports.

## ResourceLease lifecycle

Only one internal acquire/release/finalize algorithm remains; it is not publicly exported. request wraps a call, stream wraps a stream, and attempt wraps each candidate attempt; attempt context retains provider/model/attemptId/index. Ownership is recorded immediately on lease return, so observation event failures do not lose resources. Partial acquisition failure and cancellation clean up in reverse order; release or finalize failure does not prevent other cleanup, and the cleaned list is consumed to prevent duplicate calls.

## Validation entry points

### Provider pre-publication validation

Optional `validate(candidate, signal)` on `addProvider` / `updateProvider` runs before publication. The host can first query the candidate's real models; replacement occurs only if the callback returns normally, and an exception retains the old instance. There is no need to create a second Synax or access the internal ContributionHost. This option applies only to Providers and does not change the Provider plugin factory contract.

```ts
await synax.updateProvider(configuration, {
  timeoutMs: 5000,
  async validate(candidate, signal) {
    signal.throwIfAborted();
    if (!candidate.language?.models) throw new Error('Model discovery unavailable');
    const models = await candidate.language.models();
    if (!models.length) throw new Error('No available models');
  },
});
```

A late validation result cannot publish after cancellation, a newer update, removal, Synax closure or plugin generation revocation. A failed candidate is cleaned up by its original Effect; failed cleanup can be retried with the existing `retryProviderCleanup(id)`. Validation timeout uses a positive `timeoutMs` first, then `factoryTimeoutMs`, or 10 seconds if neither is configured. The callback should cooperate with the cancellation signal; arbitrary JavaScript cannot be guaranteed to stop forcibly. Directly supplied Provider values are also published after validation, but their external resources remain caller-owned. This entry point does not handle Admin persistence, secret revocation or model UI projection; those remain host responsibilities.

Cancelling the wait does not mean the factory has finished. The original Host still owns the original factory, candidate cleanup and release of late `acquire` resources; wait for them to settle before reactivating the same ID. Cleanup exceeding `cleanupTimeoutMs` (10 seconds by default) blocks reactivation, makes removal return degraded and makes close throw; none of these means resources have been released. Cleanup or close can be retried after the factory actually finishes. Concurrent close calls wait for the same cleanup, and a failed close does not make later calls falsely succeed.

`typecheck:author-contracts` actually runs the TypeScript compiler to check rejection negative cases, removed capabilities, and positive routing and multimodal cases. `test:package` packs Nerax dependencies and all Synax packages, installs them independently and reinstalls frozen, checking Node CJS/ESM, positive and negative published declaration cases, forbidden internal deep paths and browser runtime boundaries. The command retains temporary consumers, tarball SHA-256 values, lockfiles and logs for each step; it does not call a real Provider.

## Default diagnostics and private exceptions

Default execution logs and automatic `attempt:end` / `request:end` events no longer copy exception `name` / `message`; the failure category is `ExecutionError` and the message is fixed text. Default logs for Recorder, ResourceLease and hosted contribution cleanup failures likewise exclude original exception text. Request and candidate identifiers, final state, usage and explicit rejection contracts remain available for correlated diagnosis.

Exceptions received by callers, candidate error lists and private error arguments to ResourceLease `finalize` retain the original objects for controlled debugging; do not serialize them directly into HTTP responses or public logs. Endpoint adapters own their external error mappings. Authors must still ensure explicit `GatewayRejection`, plugin-provided metadata, identifiers and content are safe to disclose; existing key/string redaction is not a detector for arbitrary raw secrets. This change does not turn Server management API status, PluginAdmin diagnostics or all plugin output into a unified secret filter.
