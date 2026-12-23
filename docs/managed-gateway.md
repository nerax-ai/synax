# Embedded and remote model groups

`@synax-ai/server` exports `ManagedGateway`, `gatewayHandler`, `remoteGateway`, `gatewayChangeSchema` and `gatewayViewSchema`. This optional managed language gateway host interface is not automatically mounted into the old `synax start` and does not rewrite old `synax.json`, routes, plugins or authorization. Continue running the old gateway as before when needed; a managed host can use a compatible old gateway as upstream. Do not point two processes at the same state file.

## Minimal integration

```ts
// The service host constructs the Provider with existing protocol plugins, validates
// the endpoint, restricts DNS/private networks and forbids redirects.
// The provider must use the supplied id and manage transport resources and AbortSignal per request.
const host = new ManagedGateway({ file, key, provider });
const view = await host.snapshot();
await host.change({action:'provider', revision:view.revision, id:'main',
  baseURL:'https://models.example.org/v1', protocol:'openai-chat',apiKey:secret});
const next = await host.change({action:'group', revision:view.revision+1, id:'chat',
  members:[{provider:'main',model:'example',capabilities:['tools']}]});
const group = next.groups.find(g=>g.id==='chat')!;
for await (const event of host.stream({model:group.id,messages,abortSignal},group.ref,['tools'])) {
  // Only SDK LanguageStreamPart values are received; success requires finish.
}
await host.close();
```

Omitting file is for isolated tests only. In production use an absolute path, a private 0700 directory and a separately stored 32-byte binary key. A single process owns the state. Configuration and credentials are associated by provider ID, encrypted and authenticated together, written to a temporary file, synced and atomically replaced. A write failure does not switch the runtime; an incorrect key or corrupt file is rejected on load. After shutdown, back up the entire private directory and the key separately; restore into a new directory using the corresponding version. Do not automatically retry a write with an unknown outcome; refresh the revision first. Backups can contain old credentials, so revoke the actual upstream key when revoking access.

## Remote deployment

A separate process passes `gatewayHandler(host,{admin,inference})` to a Fetch-compatible HTTP service. Expose it only on a private network, use TLS, disable redirects and response buffering, and impose request size, concurrency and timeout limits at ingress. The two independent random service credentials must each be at least 32 characters; they are not end-user tokens. The second argument of `remoteGateway(tokens,fetchAt)` receives only the following fixed paths and RequestInit; the caller binds a trusted address server-side and must not allow the browser to choose it or obtain tokens.

- Management identity: `GET /v1/managed/models` obtains the manageable catalog; `POST /v1/managed/models` writes a `GatewayChange`. Include the current revision every time and refresh on conflict. Provider creation or rotation requires a new secret when changing address/protocol; revoke clears the secret, and deleteProvider cannot delete referenced configuration. group updates members in list order; deleteGroup deletes it. Recreating the same name after deletion produces a new ref; old authorization cannot be reused.
- Inference identity: `POST /v1/managed/stream`, JSON `{ref,input,required?}`. input uses only standard language request fields and model must be the exact group ID. The response is NDJSON; errors or interruptions do not indicate success. Cancellation propagates through AbortSignal. The upstream is OpenAI Chat, Responses or Anthropic, with plugins supplied by the host. No separate user system is required; callers must verify application permissions and user authorization on every call.

The default dispatcher handles member capabilities, capacity, ordered failover and passive cooldown; do not implement a second retry or routing layer in the host. Members declare tools, structured-output and vision, optionally with limits.context / limits.output. ready means a candidate with credentials exists, not that connectivity was probed. Provider statistics count actual attempts; group statistics count logical calls and reported tokens. These are runtime diagnostics for the current process only, reset on restart and cannot be used for billing. A group may be shared across applications; revoking credentials interrupts affected requests.

## Optional observability

The host can call diagnostics(query), costs(query) and check(input, signal). Their remote contracts are GET /v1/managed/diagnostics, GET /v1/managed/costs and POST /v1/managed/checks respectively. Return values are direct objects, without the ordinary Server success wrapper. The existing strict models and stream formats remain unchanged. When an old service lacks a capability, treat it as unavailable; do not automatically turn it into ordinary inference.

Management requests use a separate admin Bearer credential. Active test calls also require the inference Bearer credential in the x-synax-inference request header; remoteGateway sets it in the trusted host. Transmit only over controlled connections; proxies must not log either header, and redirects must be disabled. Do not give credentials to the browser. In embedded mode the host is responsible for caller privilege separation. Execute test calls only after explicit authorization at the trusted end. See [management operations and estimation](operations-observations.md).
