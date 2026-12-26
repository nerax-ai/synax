# @synax-ai/server

Hono server wrapper for Synax. It loads configured plugins, creates a `Synax` runtime, exposes management APIs, and mounts endpoint/API plugins.

## Install

```bash
npm install @synax-ai/server
```

## Usage

```ts
import { createServer, FileConfigStore } from '@synax-ai/server';

const { app, synax } = await createServer({
  configStore: FileConfigStore.forApp('my-app'),
});

Bun.serve({
  port: 3000,
  hostname: '127.0.0.1',
  fetch: (request, server) => app.fetch(request, { remoteAddress: server.requestIP(request)?.address }),
});
```

The config store returns a `ServerConfig`:

```json
{
  "appName": "my-app",
  "plugins": ["@synax-ai/provider-openai-chat@0.2.0", "@synax-ai/endpoint-openai@0.2.0"],
  "providers": [{
    "id": "openai",
    "use": "@synax-ai/provider-openai-chat/openai-chat",
    "options": {
      "apiKey": { "backend": "env", "name": "SYNAX_OPENAI_API_KEY", "revision": "deployment-v1" },
      "baseURL": "https://api.openai.com/v1"
    }
  }],
  "groups": [{ "id": "chat", "members": [{ "id": "fast", "provider": "openai", "model": "gpt-4o" }] }],
  "endpoints": [{ "use": "@synax-ai/endpoint-openai/openai", "basePath": "/" }],
  "api": [],
  "caller": {
    "trustHeaders": true,
    "authenticatedHeader": "x-synax-authenticated-caller",
    "hostAssertedHeader": "x-synax-caller-id"
  },
  "authorization": { "groups": { "chat": { "callerIds": ["alice"] } } },
  "startup": { "timeoutMs": 10000 }
}
```

This example assumes an authenticated proxy that strips untrusted caller headers and sets the identity. Do not enable header trust on a directly exposed service. The OpenAI endpoint already owns `/v1`; mount it at `/` for `/v1/models` and `/v1/chat/completions`. Keep the upstream provider URL separate.

Install and enable the referenced plugins before using their contributions. Supply `SYNAX_OPENAI_API_KEY` to the Server process through a protected deployment secret mechanism. Hosted Provider configuration requires a `SecretRef`, not a plaintext key, and an explicit `baseURL`; see [Server API](API.md#post-apiproviders). The environment reference's revision is a deployment label, not an automatically versioned secret store. Do not commit credentials.

## Endpoint mount paths

See [Runtime lifecycle and configuration updates](https://github.com/nerax-ai/synax) (`docs/runtime-lifecycle.md` in the repository) for the current online/offline and cleanup rules. Existing-target refresh and new route topology are different operations; persistence is not proof that a new URL is live.

An Endpoint's registered routes are relative to its configured `basePath` (or the plugin's default). For example, a plugin route `/v1/messages` mounted at `/` is served at `/v1/messages`; mounted at `/anthropic/`, it is served at `/anthropic/v1/messages`. Trailing slashes in mount paths are normalized. API plugins additionally receive the `/api` prefix.

Each canonical final URL prefix has one owner across Endpoint and API contributions, including the API `/api` prefix. Different owners cannot share it: startup reports a route conflict and keeps the first owner available; management additions return 409 before saving a conflicting configuration. Synax does not merge their route tables. Configure distinct prefixes when deploying multiple endpoint protocols.

Endpoint additions are serialized within one Server, including injected custom stores. `FileConfigStore.addEndpoint` also checks explicitly configured paths inside its existing shared-file transaction. Plugin defaults are resolved from live slots, never guessed as `/`; a file-only store cannot resolve an unloaded plugin's default path. Cross-process coordination of arbitrary custom stores is their responsibility, not a guarantee of the per-Server queue.

Nested mount paths are matched before parent/root paths regardless of configuration order. A matched but unavailable nested slot returns its tombstone response instead of falling through to the parent. Refreshing the same owner replaces its target; adding route topology still requires the existing `pending_restart` flow. The management authorization boundary remains in front of all plugin routes under `/api`.

The `/api/plugins` namespace is reserved for the built-in administration adapter. Unknown paths and unsupported methods return 404 rather than falling through to an Endpoint, even for an authenticated/local request. Public discovery exemptions apply only to GET/HEAD on `/api/models` and `/api/model-catalog`.

## Management Security

Management APIs under `/api/*` are local-only by default. Local-only access is based on the trusted peer address passed to Hono through `remoteAddress`, not the user-controlled `Host` header. Remote access requires `management.allowRemote: true` plus `management.authToken`; send the token as `Authorization: Bearer <token>`.
Browser-origin cross-site writes to local management routes are rejected unless the request is authenticated. The CLI server entrypoint binds to `127.0.0.1` by default; set `HOST` only when you also configure remote management authentication.
If you mount `app.fetch` yourself, pass the runtime peer address as shown above. Without that trusted peer signal, management routes require bearer authentication even when `Host` says `localhost`.

Public gateway discovery routes are available without plugin-management access:

- `GET /api/models`
- `GET /api/model-catalog`

Plugin catalog, descriptor, snapshot, operation, lock, and event access is never public. It is served by the Host-owned `PluginAdminService` under `/api/plugins/*` after authentication and grant projection.

Config, provider, group, endpoint, and model-catalog responses use `redactSecrets()` before returning JSON.

Endpoint plugins can call `ctx.caller?.(request)` and pass that caller through client invocation options. Caller headers are ignored by default; set `caller.trustHeaders: true` only behind a trusted upstream that strips client-supplied identity headers. When trusted, the server maps configured caller headers into `unknown`, `host_asserted`, or `server_authenticated`, while core authorization policies enforce group/model access before dispatcher execution.

Server is the optional gateway host, not a required business-control platform. It can expose local auth, telemetry, analytics, and plugin-provided policy metadata, but product users, tenants, subscriptions, billing, price tables, and long-window quota stores should live in plugins or the calling application.

## Server Boundary

Use server when you want a deployable gateway process, config APIs, endpoint mounting, telemetry retention, analytics aggregation, CLI/web data, and optional local policy helpers. Server can host simple or reference implementations such as trusted caller headers, local management auth, in-memory RPS/RPM/concurrency limits, cache/maintenance plugins, or external policy adapters.

Keep business authority outside the default server. Product user accounts, tenant membership, SSO, subscription packages, 5-hour/day/week/month quota ledgers, token correction policy, price tables, cost accounting, invoices, and distributed lease stores should be application-owned or plugin-owned. Those systems should enter Synax through caller identity, policy hooks, resource leases, response hooks, and recorder facts.

Server analytics reports what the gateway observed. It can show request count, RPM, TPM, current concurrency, latency, success rate, and usage quality buckets. It should not silently turn estimated or disputed usage into billable exact totals.

## Runtime Status

`GET /api/runtime/status` returns core-derived status:

```json
{
  "success": true,
  "data": {
    "runtime": { "id": "runtime", "kind": "runtime", "display": "running" },
    "providers": [],
    "groups": [],
    "dispatchers": []
  }
}
```

Provider load failures during startup are recorded as failed provider statuses instead of preventing the server from starting. This keeps config/status APIs available so operators can inspect and repair the configuration.
Startup work is timeout-bounded. Use `startup.timeoutMs` for the default timeout, or override `startup.pluginLoadTimeoutMs`, `startup.providerLoadTimeoutMs`, `startup.endpointLoadTimeoutMs`, and `startup.apiLoadTimeoutMs` per phase.

## Plugin Administration

The Server or an embedded Host owns the only online `PluginRegistry` and writer lease for a runtime domain. CLI, Web, and agent clients call the same serializable `PluginAdminService`; they never create a fallback local Registry.

The service uses three grants:

- `plugins.inspect`: catalog, descriptors, and source inspection.
- `plugins.observe`: snapshots, operations, and subscriptions.
- `plugins.manage`: desired-state mutation and cancellation.

Read-only agents receive inspect and observe grants by default. Principal, origin, grants, and approval claims are derived from trusted authentication and transport state; client-supplied claims are ignored. Non-loopback administration requires TLS or an explicitly trusted TLS-terminating proxy. Credentials stay in authorization headers or protected cookies, never URLs.

`config.plugins` is only a resumable first-bootstrap seed. The Host persists a runtime-domain identity and bootstrap digest/state; completed bootstrap is not replayed after later online changes. Failed required plugins leave the authenticated administration plane available in degraded-recovery mode.

Endpoint/API routes use stable Host-owned slots. Generation revocation tombstones the target before closing the old Host scope. A topology change returns a complete `pending_restart` projection rather than implying that the new path is already live.

Offline source inspection is a separate supply-only operation. It does not start a Manager, take a writer lease, write desired state, publish artifacts, install dependencies, import runtime code, or execute plugin setup.

## Endpoint Plugins

Endpoint plugins get access to Synax clients and model listing through `EndpointContext`. API plugins mounted under `/api` currently get model listing only.

Protocol-specific fast paths and OpenAI-compatible routes belong in endpoint/provider plugins. The core package records passthrough decisions, while the server remains the control plane and plugin host.

Plugins can use structured policy decisions, resource lease hooks, response hooks, and short-circuit results from `@synax-ai/sdk` to implement limits or fallback behavior. Server records the resulting facts; it does not need to know the plugin's quota storage or settlement algorithm.

## Exports

```ts
export { createServer, FileConfigStore };
export type { ServerOptions, SynaxServerBindings, ServerConfig, EndpointConfig, ConfigStore };
```
