# Runtime lifecycle and configuration updates

This is the consolidated guide to the current mechanisms, based on Synax `14507ed2f7bda4f56bd3b0a702e2c8fe4443e3df`. The old request-counting guide is now a historical entry point. Public types define API signatures; see the [Server API](../packages/server/API.md) for deployment operations.

## Four distinct resource boundaries

| Boundary | Responsibility | Outside its responsibility |
| --- | --- | --- |
| Nerax `ContributionLease` and generation | Bind canonical contribution references to the currently callable generation; revoked contributions lose invocation rights | Provider configuration, request quotas, HTTP routes |
| Host `EffectScope` | Resources, signals and cleanup for a Provider, Dispatcher, Endpoint or API instance | A second installation state or business database |
| Request `ResourceLease` | Acquire/release/finalize for requests, streams and attempts; clean up acquired resources even on failure | Plugin generations, a global configuration update queue or distributed limits |
| Server route slot | Switch targets under a fixed URL prefix; tombstone on revocation | Dynamically creating every new route or replacing management authorization |

A runtime domain has one host-owned Registry and writer lease. CLI, Web and agents use the same management service rather than creating separate runtime registries. SDK DTOs are serializable contracts and do not carry factories or resource handles.

## Configuration and contributions

A Manifest declares descriptors; plugin `setup(ctx)` binds implementations using `ctx.bind()`. The Host uses `<plugin-id>/<contribution-id>`, for example `@synax-ai/provider-openai-chat/openai-chat`; old short references are unsupported.

Core accepts an explicitly injected Registry, needed only for plugin contributions. An SDK `Provider` value can be supplied directly to embed Core; see the [minimal example](../packages/core/README.md#quick-start). External resources belonging to a directly supplied value remain the caller's responsibility and are not transferred to the plugin Host by passing it to Core.

Factories assign resource ownership using Host context `defer`, `acquire` and `signal`. After cancellation, timeout or replacement, the original Host still cleans up late values and resources. A timeout ends the wait; it cannot forcibly terminate arbitrary JavaScript.

## Provider updates and revocation

`addProvider` rejects an existing ID; `updateProvider` constructs and validates a candidate before publication. Optional `validate(candidate, signal)` validates before publication; see [author migration](migrations/author-contracts.md#provider-pre-publication-validation). A failed candidate leaves the old instance in place.

A same-generation configuration replacement publishes the candidate before cleaning up the previous value. If cleanup fails, the new value remains authoritative and status may show degraded; `retryProviderCleanup(id)` retries cleanup. There is no global barrier waiting for every request to finish before applying an update.

Plugin refresh, disable, uninstall, loss of authorization or shutdown revokes the old generation, cancels it and closes its Host scope. Server subscribes to Registry events and rebuilds available generations from current configuration; after an event gap it fetches a new snapshot to reconcile. When embedding Core alone, rebuilding remains the caller Host's responsibility, not a Core automatic recovery guarantee. Revoked contributions must no longer be selected; failure of a new generation cannot revive a revoked one.

Provider removal cancels pending candidates and revokes the current selection entry. Failed cleanup and unfinished factories remain owned by the original Host; wait for them to settle before reactivation, and do not mark them released on timeout. Core `close()` can be retried after failure; concurrent close calls wait for the same cleanup. The Server close handle cleans up subscriptions and its own Registry; an externally injected Registry must be closed and its writer lease released by its owner. Embedded callers must manage the corresponding close handles and must not generalize Core's retry guarantee to arbitrary host wrappers.

## Requests, streams and in-flight work

Callers do not maintain a global request count. Core wraps the request, the entire stream and each attempt by the default Dispatcher, recording IDs, candidates, usage and final states. `ResourceLeaseHook` can integrate external concurrency or quota policy: acquired resources are owned immediately, and partial acquisition failure releases/finalizes in reverse order. One cleanup failure does not skip the rest, and a consumed list is not released again.

Stream completion, errors, cancellation and caller iterator closure all pass through the resource boundary. Plugin revocation also closes the Host scope; authors must cooperate with the signal. In-flight work may already have captured an old Provider: arbitrary external requests are not guaranteed to finish uninterrupted after revocation, and uncooperative third-party code cannot be forcibly interrupted. Custom Dispatchers must maintain their own candidate attempt behavior and cannot assume every default Dispatcher attempt guarantee.

Recorder is an observation interface, not another Metrics system; long-term statistics belong to the host. Default execution logs do not copy private exception bodies. Authors must ensure their identifiers, metadata and rejections are safe to disclose.

## Existing routes and new topology

Each final canonical URL prefix has one owner; API contributions also carry the `/api` prefix. Conflicting owners produce a conflict, with online additions returning 409; independent plugins' route tables are not merged.

An existing slot supports target refresh for the same owner across generations. Revocation tombstones first, then cleans up old resources; a missing target returns 410 and `plugin_route_tombstone` and cannot fall through to a parent path. Nested prefixes match before parent/root paths. Management authorization precedes `/api` plugins; `/api/plugins` is reserved for the built-in management adapter.

A new Endpoint requires an explicit `basePath`. Saving returns `pending_restart`, including desiredRevision, pendingConfigurationRevision, activeInstanceId, effectiveConfigurationStatus, restartOwner/restartAction and confirmation. An old target may be `active_previous`, while an unmounted target is unavailable; this does not promise the new URL is live. Follow the host restart handoff; plugin refresh does not mount new topology.

Endpoint deletion tombstones first, then closes the handle; the response explicitly reports complete or degraded/retryable. A restart is not required to stop the old target. Re-adding configuration still follows the pending-restart handoff and does not promise revival without restart. API contributions mount from startup configuration; there is currently no additional CRUD protocol.

## Online, offline and persistence

| Operation | Current behavior |
| --- | --- |
| Online Provider add/update | Construct and validate before persistence; operation/status describes failures, cancellation and rollback; this is not a cross-system atomic transaction |
| Online Provider removal | Returns 409 when referenced by a Group; successful removal revokes the runtime value and returns resource status |
| Online Group add/update/remove | Saves configuration and updates selection without restart; a save failure is not a successful runtime update |
| Online Endpoint addition | Validates ownership and saves, returning pending-restart status without immediately creating a route |
| Online Endpoint removal | Deletes configuration, tombstones and cleans resources; may be degraded |
| CLI `--offline` | Local configuration and static Manifest checks only; does not update the running Server |

Online Plugin, Provider and Endpoint CLI commands contact `http://localhost:3000` by default; `--server` or `SYNAX_SERVER_URL` selects the host, and failures do not silently fall back offline. Group CLI remains an explicit exception: add is local only, list/remove are online only when Server is explicitly configured, and there is no `--offline`; use the Group HTTP API for online creation. Local CLI success does not mean the runtime was updated. `config.plugins` is a first-bootstrap seed with digest/status; thereafter Registry maintains online installation state and does not replay the seed over changes.

`FileConfigStore` uses existing storage JSON update transactions. Endpoint additions are serialized within one Server, and the file store also checks shared-file transactions for explicit paths. Implementers of cross-process custom stores own their transactions, locking and consistency; a local queue does not imply cross-process safety in every deployment. Core does not handle file persistence.

Plugin desired configuration uses Host-owned secret references, resolving secrets only within authorized candidates. This does not mean an application's own `ServerConfig` file is inherently free of raw secrets; applications must protect configuration and secret storage and must not commit raw secrets. Management response redaction is not a complete secret detector.

## Management security

Ordinary configuration/runtime management APIs default to the host-provided trusted loopback peer; a `Host` header does not prove a local origin. Remote access requires `management.allowRemote` and `management.authToken`. These APIs do not uniformly enforce TLS or plugin grants themselves; deployers must provide secure transport and must not expose the raw HTTP management port.

PluginAdmin separately validates origin, credentials and transport: remote requests require direct TLS or a configured trusted TLS proxy, and credentials must not be placed in URLs. Configured principal tokens can be authorized by their grants without allowRemote; the compatible operator authToken path requires allowRemote. `plugins.inspect`, `plugins.observe` and `plugins.manage` separately control inspection, observation and modification; clients cannot self-declare permissions. Do not describe the checks for these two entry points as identical.

Only GET/HEAD model discovery can bypass management authorization; plugin catalog, descriptor, snapshot, lock and event are not public. Subscriptions have cursor/gap and lifecycle limits; fetch a new snapshot after a gap instead of inferring complete state from missing events.

## Verifiable sources

Implementation: [Provider publication/close](../packages/core/src/synax.ts), [contribution Host](../packages/core/src/plugin-runtime.ts), [request resource algorithm](../packages/core/src/resource-leases.ts), [route slot](../packages/server/src/route-slot.ts), [Server operations](../packages/server/src/server.ts), [configuration store](../packages/server/src/config-store.ts).

Regression: [candidate/revocation/late cleanup](../packages/core/test/synax.test.ts), [requests and streams](../packages/core/test/dispatcher-runner.test.ts), [route owner/nesting/pending restart](../packages/server/test/route-mounting.test.ts), [management adapter](../packages/server/test/plugin-adapters.test.ts). These exact sources were run in the the prior revision formal integration; this documentation consolidation does not relabel those results as a new task run and is not a production release or full Linux validation.
