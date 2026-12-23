# Multi-user platform integration

Synax handles model protocols, Provider lifecycle and optional decisions. It does not own the platform user database or perform object authorization for the host.

## Model connections

The platform creates a separate Synax host for each authorized connection and reuses installed Provider contributions without sharing mutable authorization headers or a global default key across users. Cache keys include at least space, user, connection ID and credential version; identical public Provider/Group IDs do not imply the same connection. The platform checks connection ownership, capabilities and network policy at admission and execution, and does not treat an owner in user input as an identity.

Persist only `SecretRef` in configuration. Check undecrypted configuration with `authorizeContributionConfiguration`, then let host `resolveSecret` decrypt within the authenticated scope. Never use another user’s reference or the author’s key as a default. Manage connections with existing `addProvider`, `updateProvider`, `markProviderRemoved` and `close`; when revoking a connection, first block new Runs, then cancel active Runs using that credential version, and finally release the host. Ordinary publication must not become global rotation or silent billing fallback.

`platform-connections.test.ts` uses one Registry, identical public IDs and two independent hosts to verify that credential resolution, concurrent calls, rotation and cleanup do not interfere. The test Provider uses synthetic credentials; it does not validate a real external model. Providers remain subject to host trust and network boundaries; this is not a tenant script sandbox.

## Finite decisions

```ts
import { JevDecisionClient } from '@synax-ai/core';
import type { FiniteDecisionClient } from '@synax-ai/sdk';

const decisions: FiniteDecisionClient = new JevDecisionClient({
  apiKey: approvedDecisionCredential,
});
const result = await decisions.decide({
  question: 'Select an Agent suitable for this request',
  state: { prompt: permittedPrompt },
  candidates: authorizedAgents.map(agent => ({ id: agent.id, description: agent.description })),
  timeoutMs: 2500,
  minimumConfidence: 0.8,
  signal,
});
```

`FiniteDecisionClient` is a small replaceable interface independent of LanguageClient, without a second chat protocol, routing repository or execution loop. Explicit Agent/model bindings execute directly without a decision call. The client can be omitted or disabled with `{ enabled: false }`; it does not read an environment key or require a Jev account for normal model calls.

The Jev adapter uses the Typesafe `POST /v1/systemone` `state + questions + criteria` protocol, with default model `jev-1.13.0`. HTTPS address and model can be configured explicitly; redirects are not followed and retries are not automatic. Requests and responses are each limited to 64 KiB, with at most 128 unique candidates and a default 2.5-second total deadline. Cancellation and deadline apply while awaiting both fetch and the response body.

A successful result is `selected`, containing the candidate ID, confidence, distribution, actual returned model and available token usage. Model mismatch, an out-of-range candidate or invalid distribution returns `unavailable/invalid_result`; low confidence, timeout, cancellation, upstream errors and disabling have distinct reasons. Raw upstream exceptions and keys are not returned. Confidence is not an actual success rate.

The platform must filter authorized candidates before the call and recheck permissions, version and capability after the result. Users/deployers must explicitly authorize where decision data goes and its cost; send only necessary redacted task summaries, not credentials, full history or other tenants’ metadata. The interface can prevent accidentally sending its own decision key, but cannot automatically identify every business secret. A single or explicitly bound candidate needs no model decision; for other unavailable cases the platform chooses clarification, rule fallback or rejection, without silently calling someone else’s paid model.

## Verification boundaries

`bun test packages/core/test/platform-decision.test.ts packages/core/test/platform-connections.test.ts` checks decision protocols, error boundaries and connection lifecycle. Real Jev quality/latency/cost comparisons, real model protocols, self-hosted networking and Ganyx HTTP/SSE require separate platform integration validation; these unit tests do not replace it.

## Optional multi-question decisions (independent of chat)

Chat-only users and users of the older Jev single-choice interface do not need to install or register a new package. For multiple questions, the host separately installs `@synax-ai/provider-systemone` from the same release batch as the current SDK/Core, authorizes network through the existing Registry mechanism and enables it. Synax does not deploy models or read model files. The following example assumes the registry has enabled the plugin and the host supplies resolveSecret.

```ts
const synax = new Synax({
  registry, resolveSecret, providers: [],
  groups: [{ id: 'gate', options: { minimumConfidence: 0.85 }, members: [
    { provider: 'local', model: 'laya', metadata: { limits: { context: 512, output: 16 } } },
    { provider: 'cloud', model: 'jev-1.13.0' },
  ] }],
});
const use = '@synax-ai/provider-systemone/systemone';
await synax.addProvider({ id: 'local', use, options: {
  endpoint: 'https://decision.example.org/v1/systemone', responseModel: 'laya-rl-agent',
} });
await synax.addProvider({ id: 'cloud', use, options: {
  endpoint: 'https://api.typesafe.ai/v1/systemone',
  apiKey: { backend: 'vault', name: 'jev', revision: '1' },
} });
const result = await synax.decision.askBatch({
  model: 'gate', state: { summary: 'The bill needs verification' },
  questions: {
    followup: { type: 'boolean', instructions: 'Is more information required?' },
    team: { type: 'choice', instructions: 'Which team should handle this?', criteria: { billing: 'billing', support: 'support' } },
    urgency: { type: 'score', instructions: 'How urgent is it?', criteria: ['low','medium','high'] },
  },
  // Only the host may pass allowedFallbacks: ['cloud'] after approving this outbound call, cost, candidates and connection versions.
});
if (result.status === 'unavailable') { /* Stop, clarify or request human review; do not approve automatically. */ }
// On service shutdown or uninstall: await synax.close()
```

Single-question askBoolean / askChoice / askScore put instructions and criteria at the request top level, with a fixed answer key of answer. Batch answers correspond to question names; the whole batch is rejected rather than returning partial success. A score is the expected grade starting at 0. Boolean probabilities.true is the raw Noul; confidence is not generated when upstream does not provide it, and checks use the selected side’s probability and any returned confidence. Choice and Score require a complete distribution and raw confidence. answerConfidence is an independent optional calibrated value and does not replace confidence. Scores across deployments cannot be compared directly; calibrate by group before release. The default threshold is 0.8 and requests may only tighten it. No confidence value authorizes tools, approvals or permissions.

Group members are ordered; an explicitly selected member is not bypassed. By default only the preferred member is authorized, and no outbound fallback is implied when it is missing or filtered. Specified fallbacks authorize only their provider instances; the default dispatcher retries the next candidate only when a plugin explicitly reports temporary unavailability (429, 502, 503, 504). Other errors, refusals, truncation, cancellation, low confidence and timeout are not replayed. The total 2.5-second deadline is shared (timeoutMs can be increased to 60 seconds). Decision members are not listed as chat models; read actual deployment declarations from member metadata.limits in listModelCatalog and control context before the call against each member’s minimum available capacity, without substituting bytes for token counts. Pass only necessary redacted state to authorized trusted plugins.

### External service configuration

- Jev uses the complete HTTPS address /v1/systemone and a host-resolved Bearer credential; confirm the deployed model ID. The old JevDecisionClient does not use the plugin or add fallback.
- Self-hosted Laya uses an externally deployed /v1/systemone and declares limits for the actual checkpoint. If the returned model ID differs from the request, explicitly fix the allowed returned ID with responseModel. Do not expose unauthenticated services; production uses an authorized HTTPS endpoint that passes gateway egress checks. Retain existing private-network and DNS restrictions; only an isolated loopback simulation may set both Host allowLoopbackEgress and plugin allowLoopbackHTTP, and it must not carry a secret.
- OpenRouter uses https://openrouter.ai/api/v1/decisions and a separate SecretRef. Only the three compatible question types are supported; pin the actual returned version. If the backend omits required fields such as probability or confidence, reject as invalid_result rather than guessing.
- Each batch has 1–128 questions, Choice has 1–128 text options, and Score has 1–10 ordered text grades. Requests and responses are each limited to 64 KiB. Do not put secrets in addresses, state or questions. Mock tests do not prove real-world effectiveness.
