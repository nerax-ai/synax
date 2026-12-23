# Request tracking (historical entry point)

This file previously described request counting and delayed configuration updates; that is no longer the current implementation. The old content remains in Git history and must not be used to write caller code.

See [Runtime lifecycle and configuration updates](docs/runtime-lifecycle.md) for the current rules. Core manages resource boundaries for requests, streams and candidate attempts; Nerax lease and Effect manage contribution generations and host resource cleanup. These responsibilities differ, and callers do not need to maintain a global request-counting protocol.
