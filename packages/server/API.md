# Server API

Product configuration, runtime, telemetry and analytics responses use:

```json
{ "success": true, "data": {} }
```

or:

```json
{ "success": false, "error": "message" }
```

Unsupported or diagnostic responses may also include safe structured `data`.
`/health` instead returns `{ "status": "ok", "version": "0.2.0" }`; Plugin Administration preserves its native Nerax DTOs and errors rather than this product envelope.

## Public Discovery

These routes are available without management access:

### GET /health

Returns server health and the `@synax-ai/server` package version.

### GET /api/models

Returns the compatibility model list from `synax.listModels()`.

### GET /api/model-catalog

Returns the redacted group-first model catalog from `synax.listModelCatalog()`.

Plugin descriptors are not public discovery data. Authenticated clients use the Plugin Administration routes below.

## Management Access

Management routes are local-only by default. Local-only access is based on a trusted peer address supplied by the host runtime, not the user-controlled `Host` header. Remote access requires both `management.allowRemote: true` and an explicit management auth token. Send it as `Authorization: Bearer <token>`.
Browser-origin cross-site writes to local management routes are rejected unless they carry a valid management token. Do not expose the server on a non-loopback interface without `management.authToken`.
When hosting with Bun, call `app.fetch(request, { remoteAddress: server.requestIP(request)?.address })`. Without that trusted peer signal, management routes require bearer authentication even if the request uses `Host: localhost`.

Secret-like values in config, provider, group, endpoint, and model-catalog responses are redacted.

## Plugin Administration

The Server-owned `PluginAdminService` is the only online plugin control plane. Responses preserve Nerax desired revisions, `managerEpoch`, operation IDs, target generations, structured conflicts, stable error codes, and authorization-minimized projections without wrapping plugin work in the Synax product `OperationRegistry`.

- `POST /api/plugins/actions` — execute install, enable, disable, configure, refresh, retry, uninstall, cancellation, source inspection, operation reads, or lock apply actions.
- `GET /api/plugins/snapshot` — authorized Manager snapshot and watermark.
- `GET /api/plugins/catalog` — minimized authorized catalog projection.
- `GET /api/plugins/descriptors` — descriptor state joined with current resolvability.
- `GET /api/plugins/lock` — export a sanitized portable lock.
- `GET /api/plugins/events?afterCursor=<cursor>` — bounded SSE subscription with event/gap delivery.

Grants are `plugins.inspect`, `plugins.observe`, and `plugins.manage`. The Server constructs the principal and grants from trusted authentication; request bodies cannot self-issue authority. Authorization precedes source I/O, mutation, output construction, cancellation, or subscription allocation.

For non-loopback administration, plaintext HTTP and untrusted forwarding headers fail closed. Use direct TLS or a configured trusted TLS proxy. URL credentials and reusable query tokens are rejected. Subscriptions are bounded globally and per principal, rate-limited, and closed on disconnect, authorization loss, idle expiry, or maximum lifetime. A gap requires the client to fetch a new snapshot and resume after its watermark.

Plugin route topology changes can return `pending_restart` with desired and pending revisions, active instance identity, effective-configuration state, restart owner/action, and eventual applied or failed confirmation.

Endpoint plugins can bind caller identity before entering core through `EndpointContext.caller?.(request)`. Caller headers are ignored by default. Set `caller.trustHeaders: true` only when a trusted upstream authenticates callers and strips spoofed client identity headers. When trusted, the server reads:

- `x-synax-authenticated-caller` as `server_authenticated`
- `x-synax-caller-id` as `host_asserted`

Override these with `caller.authenticatedHeader` and `caller.hostAssertedHeader` in `ServerConfig`. Group/model authorization can be configured through `authorization.groups`; the server converts it into a core policy so rejection and candidate filtering happen before dispatcher execution.

Structured gateway rejections such as `deny`, `throttle`, `quota_exceeded`, and `capacity_exceeded` are emitted as telemetry facts. Server does not own product tenants, billing, price tables, or long-window quota by default; those policies can be supplied by plugins or the calling application and surfaced through safe rejection metadata.

Server API is a gateway operation surface, not the source of business truth. Built-in routes may report caller identity source, policy rejection metadata, current concurrency, request/token totals, latency, and usage quality. Product accounts, tenant membership, 5-hour/day/week/month quota ledgers, balance deduction, provider-cost correction, invoices, and enterprise permissions should be supplied by optional plugins or by the calling application.

When policy metadata includes quota or limit fields such as `limit`, `used`, `remaining`, `resetAt`, or `retryAfterMs`, the server exposes them as plugin-provided facts. It does not recompute or certify those values unless the active plugin explicitly owns that policy.

Startup work is timeout-bounded. Configure `startup.timeoutMs` for all startup work, or use `startup.pluginLoadTimeoutMs`, `startup.providerLoadTimeoutMs`, `startup.endpointLoadTimeoutMs`, and `startup.apiLoadTimeoutMs` for specific phases. Provider timeouts are reported through runtime status; endpoint/API timeouts are logged and skipped so the server can still expose diagnostics.

## Configuration

These routes manage product configuration, not Registry desired state. Inspect the returned operation/status; persistence, publication and cleanup are not a distributed atomic transaction. See [Runtime lifecycle and configuration updates](../../docs/runtime-lifecycle.md).

### GET /api/config

Returns the redacted server config.

### GET /api/providers

Lists redacted provider configs.

### POST /api/providers

Adds and starts a provider. Install and enable the referenced Provider plugin first. Hosted secret fields require a `SecretRef`; plaintext API keys are rejected rather than persisted by this route. In the default Server, an `env` reference resolves against the Server process environment. Set the named variable through the deployment's protected secret mechanism before starting the process; the revision is an application-chosen label, not automatic environment versioning.

```json
{
  "id": "openai",
  "use": "@synax-ai/provider-openai-chat/openai-chat",
  "options": {
    "apiKey": { "backend": "env", "name": "SYNAX_OPENAI_API_KEY", "revision": "deployment-v1" },
    "baseURL": "https://api.openai.com/v1"
  }
}
```

`baseURL` must be supplied; descriptor defaults are not a promise that this route merges missing options. Missing/unavailable secret references or invalid options return a load error without a successful configuration publication. Never send a real credential in this example or commit it to the config file.

### PUT /api/providers/:id

Updates a provider config and reloads it in the runtime.

### DELETE /api/providers/:id

Removes a provider config and returns a structured removed status.

Returns 409 while configured Groups reference the Provider. Removal withdraws the runtime instance and cancels pending publication; inspect degraded cleanup in the returned status rather than assuming all resources have settled. Withdrawal does not require restart.

### GET /api/groups

Lists groups.

### POST /api/groups

Adds a group.

```json
{
  "id": "chat",
  "members": [{ "id": "fast", "provider": "openai", "model": "gpt-4o" }]
}
```

### PUT /api/groups/:id

Updates a group.

### DELETE /api/groups/:id

Removes a group and returns a structured removed status.

### GET /api/endpoints

Lists endpoint plugin configs.

### POST /api/endpoints

Adds an endpoint config.

`basePath` is required for new topology. Conflicting ownership returns 409 before saving. Success includes `pendingRestart` with state `pending_restart`; the new URL is not live until Server restart applies it. `/v1` below is a deployment choice, not every plugin's fixed default.

```json
{ "use": "@synax-ai/endpoint-openai/openai", "basePath": "/v1" }
```

### DELETE /api/endpoints/:use

Removes an endpoint config.

Encode the entire reference as one parameter, e.g. `encodeURIComponent('@synax-ai/endpoint-openai/openai')`. Removal tombstones the mounted target before cleanup; reaching an unavailable slot returns 410 and `plugin_route_tombstone`. The response reports `cleanup.status` as `complete` or `degraded` with `retryable: true`, not a transported retry handle or a new retry API. Re-adding configuration follows the pending-restart rule.

## Runtime

### GET /api/runtime/status

Returns core-derived runtime, provider, group, and dispatcher statuses:

```json
{
  "runtime": { "id": "runtime", "kind": "runtime", "display": "running" },
  "providers": [],
  "groups": [],
  "dispatchers": []
}
```

## Telemetry

Telemetry routes are management routes and are local-only by default.

Every telemetry response includes coverage metadata:

```json
{
  "oldestAvailableAt": 1710000000000,
  "newestAvailableAt": 1710000005000,
  "droppedCount": 0,
  "isPartial": false
}
```

`isPartial` is true when bounded retention or incomplete event facts mean the result should not be treated as a complete historical window.

### GET /api/telemetry/events

Lists recent gateway events.

Supported query parameters:

- `cursor`
- `since`
- `limit`
- `type`
- `requestId`
- `groupId`
- `providerId`
- `operationId`

When `cursor` or `since` is present, events are returned in ascending order for polling/follow behavior. Otherwise the newest matching events are returned first.

### GET /api/telemetry/requests/:requestId

Returns all retained events for a request plus an attempt-id grouping.

### GET /api/operations

Returns retained `operation` and `operation:log` events. Supports the same cursor, time, limit, entity, and operation filters as telemetry events.

### POST /api/operations/:operationId/cancel

Requests cancellation for a running operation.

- Running operations return `200` with `{ result: "accepted" }`, record an `operation.cancel` intent, and then emit a terminal `cancelled` event for the target operation.
- Completed operations return `200` with their terminal result, such as `success`, `failure`, or `cancelled`.
- Unknown operation ids return `404` with `{ result: "not_found" }` and a diagnostic operation log.

Cancellation is best-effort for work already inside external plugin code. The server prevents cancelled provider factory results from being installed after cancellation.

## Analytics

Analytics routes are management routes and are local-only by default. Aggregation is computed from retained telemetry events in server, not in core.

### GET /api/analytics/summary

Returns a single window summary. Query parameters:

- `from`
- `to`
- `groupBy`: `group`, `provider`, `model`, or `dispatcher`

The summary includes request count, RPM, current request concurrency, token total, TPM, success/failure counts, success/failure rates, first-token latency, response latency, provider latency, usage quality buckets, and coverage metadata.

Analytics values are derived from retained gateway events. They are suitable for operational charts and plugin dashboards, but they are not a billing ledger. If a provider reports incomplete or disputed usage, analytics preserves the quality bucket so application-owned quota and billing policy can decide how to interpret it.

### GET /api/analytics/series

Returns chart-ready ordered buckets. Query parameters:

- `from`
- `to`
- `intervalMs`
- `groupBy`: `group`, `provider`, `model`, or `dispatcher`

Usage quality buckets preserve exact, mapped, estimated, unknown, disputed, and incomplete values instead of flattening them into an unlabeled total.

## Request diagnostics and manual validation

These are management routes. Only configured groups and authorized members are eligible. Do not expose them through a public inference proxy. All read operations are passive. Generate the exact OpenAPI subset with `bun scripts/diagnostics-openapi.ts` at repository root.

| Method and path | Input | Result |
| --- | --- | --- |
| GET /api/diagnostics | Optional group, requestId, limit (1–100), before (exclusive sequence) | Retained request summaries, optional next, current observed members with opaque revision and coverage. Only a requestId query includes steps. |
| GET /api/costs | Optional group, requestId, by (request/group/model/provider/hour), traffic (all/business/validation), from inclusive, to exclusive (epoch ms) | Known subtotals and completeness flags; requestId adds individual lines. Null is unknown, not zero. |
| POST /api/checks | JSON: group, provider, model, revision from the member, kind (configuration/connection/basic/stream/tools/structured), confirmed boolean | status plus optional requestId. Only passed proves the requested sample completed. A 200 response alone is not success. |

Use local checks first. For every inference check show the target, kind and possible charges and require explicit confirmation. No automatic retries. See the [operator guide](../../docs/operations-observations.md) for pricing and limitations.

### Provider model inventory (management only)

Use `GET /api/providers/:id/models` for the complete, local `{revision,models}` snapshot.
An optional `?model=...` filters by exact upstream ID, including IDs containing slashes.
A filtered revision cannot be used for a full replacement (409). A missing entry is not a ban on hand-typed group members.

`POST /api/providers/:id/discover-models` previews candidates with the current provider's transport and credentials.
It takes no URL or key and never writes. No startup or background synchronization occurs.
`PUT /api/providers/:id/models` replaces the full local list with the revision from the complete snapshot.
A duplicate ID, invalid field or inconsistent token range fails validation (400). A stale snapshot, conflicting edit
or removal of a referenced model returns 409. Discovery failure returns 502 without the upstream body.
Refreshing connection settings does not clear a saved catalog. Model IDs are scoped to a single provider.

Each entry has id, name and optional family, ownedBy, limits.context, limits.output, capabilities,
modalities and cost (USD per million tokens). Missing capacity/feature declarations mean unknown.
Explicit server prices override local model rates for future estimates. Group constraints can narrow declarations.
The existing public `GET /api/model-catalog?group=...&model=...` uses the group and public member IDs;
neither this nor the public compatibility list enumerates the provider's unused inventory.
For published members, model specifications including catalog prices are visible in both public lists.
Keep private pricing in the independent server price list instead. Input and output modalities can each be unknown.
Generate the management contract with `bun packages/server/model-openapi.ts`.
