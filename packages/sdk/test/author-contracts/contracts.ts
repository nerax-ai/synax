import type {
  Endpoint,
  EndpointContext,
  PolicyDecision,
  PolicyHook,
  Provider,
  DispatcherContext,
  LanguageMessage,
} from '@synax-ai/sdk';
import type { Synax, SynaxConfig } from '@synax-ai/core';

const policy: PolicyHook = (request, candidates) => ({
  rejection: {
    kind: 'throttle',
    reason: 'full',
    retryAfterMs: 1250,
    policyId: 'external',
    scope: request.groupId,
    limit: 3,
    used: 3,
    remaining: 0,
    limits: [{ window: 'minute', limit: 3 }],
    metadata: { candidates: candidates.length },
  },
});
const allow: PolicyDecision = { candidates: [], annotations: { observed: true } };
const multimodal: LanguageMessage = {
  role: 'user',
  content: [
    { type: 'file', data: new Uint8Array([1]), mediaType: 'image/png' },
    { type: 'file', data: new Uint8Array([2]), mediaType: 'audio/wav' },
    { type: 'file', data: new Uint8Array([3]), mediaType: 'video/mp4' },
  ],
};
// @ts-expect-error Denial kind is only available inside rejection.
const flatKind: PolicyDecision = { kind: 'deny' };
// @ts-expect-error Flat retry metadata is not an alternate rejection contract.
const flatRetry: PolicyDecision = { retryAfterMs: 100 };
// @ts-expect-error A rejection must identify its kind.
const incomplete: PolicyDecision = { rejection: { reason: 'missing kind' } };
// @ts-expect-error Invalid rejection kinds cannot be authored.
const badKind: PolicyDecision = { rejection: { kind: 'maybe', reason: 'unknown' } };
declare const synax: Synax;
synax.updateProvider({ id: 'main', use: 'example/provider' }, {
  timeoutMs: 1000,
  async validate(candidate, signal) {
    const id: string = candidate.id;
    const aborted: boolean = signal.aborted;
    await candidate.language?.models?.();
    // @ts-expect-error The candidate is a Provider, not the internal contribution Host.
    candidate.scope.close();
    void [id, aborted];
  },
});
synax.addProvider({ id: 'main', use: 'example/provider' }, {
  // @ts-expect-error Validation approves by resolving void or rejects by throwing, not boolean flags.
  validate: () => true,
});
synax.addDispatcher({ name: 'main', use: 'example/dispatcher' }, {
  // @ts-expect-error Provider validation is not an unrelated dispatcher mutation option.
  validate: (_candidate: Provider) => {},
});
declare const endpointContext: EndpointContext;
declare const dispatcherContext: DispatcherContext;
// @ts-expect-error Empty clients do not advertise supported operations.
synax.embedding;
// @ts-expect-error Endpoints only receive real implemented clients.
endpointContext.video;
// @ts-expect-error Metrics is not a second statistics injection path.
dispatcherContext.metrics;
// @ts-expect-error Statistics are supplied through Recorder, not Metrics.
const oldConfig: SynaxConfig = { providers: [], groups: [], metrics: {} };
// @ts-expect-error Empty capability objects cannot advertise provider support.
const fakeProvider: Provider = { id: 'fake', name: 'fake', image: {} };
const endpoint: Endpoint = {
  basePath: '/',
  registerRoutes(app, ctx) {
    app.get('/models', (c) => c.json({ data: ctx.models() }));
    app.post('/request', async (c) => {
      const body = await c.req.json<{ prompt: string }>();
      const prompt: string = body.prompt;
      const signal: AbortSignal = c.req.raw.signal;
      c.header('Retry-After', '2');
      // @ts-expect-error HTTP status is typed, not arbitrary text.
      c.json({ error: 'bad' }, '503');
      // @ts-expect-error Parsed request retains the declared shape.
      const invalid: number = body.prompt;
      void [signal, invalid];
      return c.json({ prompt }, 503);
    });
    // @ts-expect-error Router is a real typed registration contract, not any.
    app.notARouterMethod('/invalid');
    app.get('/typed', (c) => {
      // @ts-expect-error Handler context must retain contextual inference.
      c.nonexistent();
      return new Response('ok');
    });
  },
};
void [policy, allow, multimodal, flatKind, flatRetry, incomplete, badKind, oldConfig, fakeProvider, endpoint];
