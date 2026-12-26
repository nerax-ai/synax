# @synax-ai/cli

Command-line interface for the Synax language gateway. Language messages may carry multimodal parts; this does not expose separate embedding/image/speech/video clients.

## Install

Install Bun 1.3.14 or newer and make sure `bun` is on your PATH. npm installs the CLI; the executable runs on Bun, not Node.js.

```bash
bun --version  # 1.3.14 or newer, on PATH
npm install -g @synax-ai/cli
```

## Usage

```bash
synax --version
synax start
```

The server starts on port 3000 and binds to `127.0.0.1` by default. `synax --version` reports the `@synax-ai/cli` package version.

In another terminal, run `synax status --server http://127.0.0.1:3000` or request `GET /health`. Stop the server with Ctrl+C.

A fresh installation starts the gateway without models or credentials. Configure plugins, a provider, a model group and an endpoint before sending model requests. The optional `@synax-ai/web` dashboard is served separately; the CLI does not mount a page at `/`.

## Commands

| Command | Purpose |
| --- | --- |
| `synax start --port 3000` | Start the owned Server; records startup information in logs |
| `synax provider list/add/remove` | Provider configuration; online by default, explicit `--offline` for local configuration |
| `synax group list/add/remove` | Group configuration; `add` is local, `list/remove` online only with an explicitly configured Server |
| `synax endpoint list/add/remove` | Endpoint configuration; online by default, explicit `--offline` for local configuration |
| `synax plugin --help` | Discover online plugin administration subcommands and static inspection |
| `synax status` | Runtime status |
| `synax logs` | Retained operation logs and filters |
| `synax cancel <operation-id>` | Request operation cancellation; not a guarantee of stopping arbitrary external code |
| `synax stats` | Observed analytics, not billing authority |

Use `synax <command> --help` for exact flags. Commands that support remote access accept `--server` and `--auth-token`; supply credentials through a protected environment rather than committing them. For ordinary config APIs, `SYNAX_AUTH_TOKEN` is attached only when the Server URL is explicitly selected. Plugin administration uses its own authentication/grant contract.

## Configuration

The CLI starts with `FileConfigStore.forApp('synax')`; its configuration file is under `XDG_CONFIG_HOME` when set, otherwise `~/.config`. Startup records the selected file in the log. This illustrates configuration shape, not a complete plugin installation. Hosted Provider secret fields require a `SecretRef` and an explicit `baseURL`. Supply the referenced variable to the Server process through a protected deployment secret mechanism; do not put plaintext credentials in this file. An `env` revision is a deployment label, not automatic secret versioning:

```json
{
  "appName": "my-app",
  "plugins": ["@synax-ai/provider-openai-chat@0.2.0", "@synax-ai/endpoint-openai@0.2.0"],
  "providers": [{ "id": "openai", "use": "@synax-ai/provider-openai-chat/openai-chat", "options": { "apiKey": { "backend": "env", "name": "SYNAX_OPENAI_API_KEY", "revision": "deployment-v1" }, "baseURL": "https://api.openai.com/v1" } }],
  "groups": [{ "id": "default", "members": [{ "provider": "openai", "model": "gpt-4" }] }],
  "endpoints": [{ "use": "@synax-ai/endpoint-openai/openai", "basePath": "/" }]
}
```

Use exact versions for npm plugin sources. The OpenAI endpoint already owns `/v1` paths: mount at `/` for `/v1/chat/completions`, or at `/openai` for `/openai/v1/chat/completions`.

## Environment Variables

| Variable           | Default     | Description                                                                                   |
| ------------------ | ----------- | --------------------------------------------------------------------------------------------- |
| `PORT`             | `3000`      | Runtime port value; CLI `start --port` (default 3000) overwrites it. Use `--port` for CLI startup. |
| `HOST`             | `127.0.0.1` | Server bind host. Configure authenticated remote management before using a non-loopback host. |
| `SYNAX_SERVER_URL` | -           | Server URL used by status/log/stat/cancel and server-first management commands                |
| `SYNAX_AUTH_TOKEN` | -           | Ordinary API token when `--server` or `SYNAX_SERVER_URL` is explicit; PluginAdmin reads it independently |

## Example

```bash
# Set custom port
synax start --port 8080

# Startup log (the current CLI logger disables console output):
# Synax server running on http://127.0.0.1:8080
# Config: <platform-selected config file>
```

## Endpoints

The server provides:

- `/health` - Health check endpoint
- Custom endpoints from configured plugins (e.g., `/v1/chat/completions`)

## Plugin Administration

Plugin, Provider and Endpoint online commands default to `http://localhost:3000`; use `--server` or `SYNAX_SERVER_URL` to select another Host. Plugin commands use the Server-owned `PluginAdminService`. They do not create a local Registry or silently fall back to one. Mutations, operation query/wait/cancel, descriptors, snapshots, locks, and event cursors therefore share the same revisions and authorization semantics as Web and agent clients.

Provider and Endpoint commands use the running Server by default; explicit `--offline` reads/edits local configuration without updating it. Group is an existing exception: `group add` always edits local configuration, while `group list/remove` use the Server only with `--server` or `SYNAX_SERVER_URL`; Group has no `--offline` flag. Use the authenticated Group HTTP API for online creation. Adding an Endpoint configuration does not immediately mount a new URL. See [Runtime lifecycle and configuration updates](https://github.com/nerax-ai/synax) (`docs/runtime-lifecycle.md` in the repository).

Contribution references must be canonical: `<scoped-plugin-id>/<local-contribution-id>`, for example `@synax-ai/provider-openai-chat/openai-chat`. Legacy short names are rejected.

Explicit offline inspection is supply-only. It reads a plugin Manifest for schema prompting without taking a writer lease, changing desired state, importing runtime code, or calling plugin setup.

`synax start` owns the returned asynchronous Server close handle and handles `SIGINT`/`SIGTERM`, ensuring Host scopes and the Registry writer lease are released.

## Related

- [@synax-ai/core](https://www.npmjs.com/package/@synax-ai/core) - Core engine
- [@synax-ai/server](https://www.npmjs.com/package/@synax-ai/server) - Server implementation
- [@synax-ai/sdk](https://www.npmjs.com/package/@synax-ai/sdk) - TypeScript SDK
