# @synax-ai/web

Operations dashboard and authenticated API client for Synax Server telemetry and plugin administration.

## Boundary

`@synax-ai/web` consumes server APIs and shared `@synax-ai/sdk` DTOs without importing `@synax-ai/core`. The dashboard covers runtime status, recent operation logs, analytics totals, latency, usage-quality tables, authenticated provider/group/endpoint configuration, and the Host-owned plugin administration surface.

## Build

```bash
bun run build
```

Run from the repository root. This builds the package entrypoints, bundles the browser entry and copies `index.html` and `styles.css` into `packages/web/dist`. Serve those files and `dashboard.js` on the management origin. The package CommonJS entry is not a browser script.

## Operations guide

1. Under **Gateway overview → Add provider**, select the OpenAI Chat, Responses or Anthropic protocol. The corresponding plugin must be enabled on the server and the key environment variable configured. Enter the environment variable name in the form, not the key.
2. Under **Create model group**, select a provider and enter the actual model ID. Applications use the group identifier when making calls. Multiple models can be added, but the same provider and model cannot be repeated.
3. Under **Add endpoint**, select the protocol and base path used by external applications. For OpenAI, use `/` to serve `/v1/models` and `/v1/chat/completions`; the provider base URL is separate. Restart the server after saving to mount the new path. Before removing a provider, deal with model groups that still reference it.
4. **Request diagnostics** automatically reads retained requests and health status. Select a request ID to inspect its steps; **Reset** clears filters. Configuration checks do not access the model; active inference checks require separate confirmation. **Usage and costs** shows known subtotals, not a bill.

These forms cover common official protocols; manage other plugins and custom dispatch configuration through server configuration. For an isolated demonstration, set `data-preview="true"` on the entry element and preconfigure the server with the `SYNAX_PREVIEW_KEY` placeholder variable and official plugins. This flag controls only demonstration hints, example values and check options; **it does not isolate the network or grant permissions**. Isolate the service separately.

## API Client

```ts
import { SynaxWebClient } from '@synax-ai/web';

const client = new SynaxWebClient({
  baseUrl: 'http://localhost:3000',
  authToken: process.env.SYNAX_AUTH_TOKEN,
  timeoutMs: 30_000,
});

const status = await client.getRuntimeStatus();
const stats = await client.getAnalyticsSummary();
const cancelled = await client.cancelOperation('operation-id');
const plugins = await client.pluginAction({ type: 'snapshot.get' });
```

The Web client never creates a local Registry. Plugin reads and writes use the same `PluginAdminService` action/result contract as direct, HTTP, CLI, and agent adapters. Authorization stays in headers, and event gaps trigger a fresh snapshot followed by cursor resume.
