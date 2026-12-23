# Graceful configuration updates (historical entry point)

This file previously described waiting for all requests to finish before applying configuration; that is no longer the current implementation. The old approach remains in Git history and is not a separate supported runtime protocol.

See [Runtime lifecycle and configuration updates](docs/runtime-lifecycle.md) for the current rules: same-generation candidate replacement, plugin generation revocation, existing route target refresh and new route topology are distinct. These capabilities do not mean every update is uninterrupted or restart-free.
