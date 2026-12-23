# Investigating requests, checking costs and validating models in Operations

## Investigate a call

Open **Request diagnostics → Query** in the management interface. Viewing and refreshing do not call a model. Filter by group and output, select **Details** or enter the full request ID. An exact ID query ignores the output filter, which is restored on return to the list. Records reside in a bounded window in the current process (1,000 events by default, not 1,000 requests); restart, eviction, permission or configuration changes can make old records unavailable. In a multi-instance deployment, query the instance that handled the request.

- **Tools only** (`GET /api/diagnostics?output=tools`) filters model-returned tool instructions before pagination; it does not count tools declared in the request or client executions. Non-streaming responses count tool calls across choices; streams count them after tool input closes and the finish frame arrives, without double-counting argument fragments. Diagnostics retain only the total and up to 16 safely formatted names (at most 64 characters each), not arguments, results or tool call IDs. Use fixed tool identifiers without sensitive information. Older records with only a `tool-calls` finish reason can still be filtered, but counts are not inferred. Raw protocol passthrough does not parse the body.
- Details distinguish ingress protocol, streaming mode, dispatcher, handling mode and model finish reason. Response tokens and usage for each attempt are shown separately, without double-counting. Unrecorded does not mean zero.
- skipped denotes filtering by capabilities, modality, limits or cooldown; not called means the provider method was not entered. Up to 64 skip reasons are recorded per request. called proves only that the adapter was invoked, not that the upstream received the request or incurred a charge. Fallback counts actual calls, not candidate positions.
- first output in the list is measured from the start of the entire request; within a step it is measured from the start of that attempt. interrupted means an abnormal interruption after output; do not replay automatically. Preserve unknown when segments are missing or the dispatcher supplies no evidence.
- Member health comes from the relevant provider instance and model in the current process. unobserved has not been observed; healthy/failed reflect recent results; cooling is in cooldown; ready can be probed but does not guarantee recovery; probing already has a probe in progress; unavailable cannot be observed. Reading does not acquire recovery permission. Do not reuse previous results after changing credentials or restarting.
- Details contain only safe fields. Existing management access control and group/model authorization apply; enable trustHeaders only behind a trusted proxy that overwrites external identity headers. Do not distribute management tokens to inference users.

## Estimation method

Set prices at the top level of synax.json or in ManagedGateway constructor options, matching the provider ID and actual model ID exactly. Reload the host after changing configuration. Example numbers are for recalculation, not market quotes:

```json
{"prices":{"main":{"example":{"input":2,"cacheRead":0.5,"cacheWrite":3,"output":8}}}}
```

Prices are US dollars per million tokens. At attempt start, host configuration takes priority; otherwise the Provider's existing model catalog cost is used. Prices are not fetched over the network or changed retroactively. An explicit zero price is valid. If a provider supplies only total input and the contract really uses a uniform price, explicitly configure input, cacheRead and cacheWrite to the same unit price; never fill unknown prices with zero. When the Messages adapter does not declare uncached input and cache inclusion is unclear, total input and cost are not guessed.

Choose **Query costs** to aggregate by request, group, actual model, provider or UTC hour. Time is based on request start and intervals are inclusive at the start and exclusive at the end. By default the aggregate queries business traffic only, while a single request defaults to all traffic; verification traffic can be viewed separately. Amounts and tokens are subtotals of known values. Requests are deduplicated only within the same group; request counts across models cannot simply be added. Usage from failed attempts is included, but request-level-only information is not assigned to a model. Do not add requests and attempts together. Estimates are not for settlement; only an upstream-provided reportedUsd is listed as reported.

For 700 ordinary input, 200 cache read, 100 cache write and 300 output tokens (including 50 reasoning tokens), the example estimate is (700×2 + 200×0.5 + 100×3 + 300×8) / 1,000,000 = USD 0.0042. If another failed attempt has no usage, this is only the known subtotal; it does not imply that the failed attempt was free.

## Manual checks

Choose **Start check** on a member card. **Check configuration** checks only current configuration and the language entry point, not the key; **Connectivity** returns unverified when no safe free probe exists, and DNS resolution is not treated as model availability. Basic, streaming, tool declaration and JSON Schema checks require separate confirmation of possible charges each time. They use a fixed small sample, at most 64 output tokens and a 15-second timeout; arbitrary addresses, credentials and prompts are not accepted. Checks are limited to one authorized member under the original default dispatcher; they do not switch to a fallback model, execute tools or retry automatically. Manual calls share rate limits, health and egress constraints with ordinary requests, but results do not modify capability declarations. **Cancel** or refresh requests cancellation; charges already incurred may not be reversible. Inspect records after failure or timeout instead of retrying blindly.

Passing means the sample met the check conditions, not a promise of continued availability. Tool checks validate only returned call names, IDs and arguments; structured checks verify JSON values; streaming checks require text and exactly one normal finish, and bare EOF does not pass. Select **View call details** to trace the verification.

## Release and rollback

Build SDK, Core, Server and Web together: run `bun run build` from the root, then `bun run --cwd packages/web build:dashboard`. Serve `index.html`, `styles.css` and `dashboard.js` from dist at the same origin to management users. Preserve existing operations when an older service lacks the new endpoints. Roll back the frontend and corresponding server build as needed; there is no configuration, credential or database migration. Restart clears the observation window. Existing managed models and stream protocols remain unchanged.
