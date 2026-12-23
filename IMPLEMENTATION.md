# Configuration management implementation summary (historical entry point)

The old APIs, short contribution references and restart-after-deletion guidance in this file have been superseded by the current implementation. The old version remains in Git history and is not current operational guidance.

- Lifecycle, runtime updates, persistence and restart boundaries: [Runtime lifecycle and configuration updates](docs/runtime-lifecycle.md).
- Deployment and authentication: [Server README](packages/server/README.md).
- Current HTTP operations and errors: [Server API](packages/server/API.md).
- Author migration: [Synax author contract simplification](docs/migrations/author-contracts.md).

Online removal of Providers and Groups does not require a restart. Endpoint deletion first makes the mounted target unavailable, then cleans up its host resources; new route topology still follows the pending-restart handoff. Editing configuration offline does not update a running Server.
