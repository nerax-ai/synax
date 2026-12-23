# Synax

Synax is an embeddable model gateway: Core provides language request routing and execution composition, and SDK defines the public contracts. Server, CLI and Web are optional hosts and clients. Separate Provider and Endpoint plugins provide protocol adapters; Core does not contain accounts, billing or distributed quota systems.

## Build from GitHub

Use Bun 1.3.14. Start in an empty directory. Keep the repositories next to each other: local workspace references use these directory names. This builds from source without installing private registry packages.

~~~sh
git clone https://github.com/nerax-ai/nerax.git
git clone https://github.com/nerax-ai/synax.git
(cd nerax && bun install --frozen-lockfile && bun run build)
(cd synax && bun install --frozen-lockfile && bun run build)
cd synax
bun run test
~~~

## Current entry points

- Embedding and routing: [Core](packages/core/README.md).
- Deployment, authentication and shutdown: [Server](packages/server/README.md); [HTTP API](packages/server/API.md).
- Author contracts: [SDK](packages/sdk/README.md); [Manifest and runtime binding](PLUGIN_SCHEMA.md).
- Configuration updates, contribution generations and resource cleanup: [Runtime lifecycle](docs/runtime-lifecycle.md).
- Command-line and browser administration: [CLI](packages/cli/README.md); [Web](packages/web/README.md).
- Breaking API migration: [Author contract simplification](docs/migrations/author-contracts.md).

`AUTO_TRACKING.md`, `GRACEFUL_UPDATE.md` and `IMPLEMENTATION.md` remain only as historical entry points and no longer independently define the current mechanisms. `docs/brainstorms`, `docs/ideation` and `docs/plans` are design history, not a list of shipped features.

## Group member selection and recovery

- Requests continue to use group names. A group's catalog capabilities are the union of its members' capabilities and do not guarantee that they can be used together in one request.
- After policy and request enrichment, the gateway checks each member's explicitly declared capabilities, including tools, modalities, streaming and structured output, as well as output limits and estimated text context. Ineligible members do not participate in fallback; if none are eligible, it returns `no_eligible_member`. Members can further restrict constraints through existing `metadata.limits`, `metadata.capabilities` and `metadata.modalities.input`; ordinary JSON objects do not require JSON Schema capability. Capabilities absent from old configuration are not treated as unsupported. Text estimates are not provider counts and do not estimate binary attachments.
- The built-in Dispatcher passively cools down language calls: after three consecutive recognizable upstream failures, it waits 30 seconds before allowing a single recovery probe. 429 has a separate cooldown and uses a recognizable retry duration when present (up to five minutes). State is recorded per Provider instance and model in the current process. An explicitly selected member fails fast while cooling down without switching models; the System One decision chain does not participate. Embedded users can set `memberCooldown: false`.
- Synax connects only to running model APIs. Connecting a local model likewise means configuring its Provider and address; Synax does not start the model process. Decision plugins are optional.

## Verification boundaries

Protocol tests do not imply deployment or provider certification.

Optional: [Managed model groups (embedded and remote contracts, secrets and recovery)](docs/managed-gateway.md)

[Operations: request diagnostics, passive health, cost estimates and manual checks](docs/operations-observations.md)

## Contributing

See the [contribution guide](CONTRIBUTING.md) for language, commit, and release conventions.

## License and reporting

[MIT](LICENSE) for original code. See [third-party notices](THIRD_PARTY.md), [contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md).
