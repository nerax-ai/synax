import { expect, test } from 'bun:test';
import * as Core from '../src/index';

const model = 'jev-1.13.0';
const request = { question: 'Which authorized Agent fits?', state: { prompt: 'inspect pods' }, candidates: [
  { id: 'ops', description: 'Read-only Kubernetes inspection' }, { id: 'docs', description: 'Documentation' },
] };
const answer = (choice = 'ops', confidence = 0.9, probabilities = { ops: 0.9, docs: 0.1 }) => ({
  model, answers: { selection: { type: 'choice', choice, confidence, probabilities } },
  usage: { input_tokens: 12, output_tokens: 2 },
});

test('Jev is an optional finite decision port, not a language Provider or implicit environment key', async () => {
  expect(typeof Core.JevDecisionClient).toBe('function');
  let calls = 0;
  const disabled = new Core.JevDecisionClient({ enabled: false, fetch: (async () => { calls++; throw new Error('not called'); }) as typeof fetch });
  expect(await disabled.decide(request)).toEqual({ status: 'unavailable', reason: 'disabled' });
  expect(calls).toBe(0);
  expect(() => new Core.JevDecisionClient({})).toThrow('apiKey');
});

test('serializes the systemone protocol and validates the finite candidate answer', async () => {
  const calls: Array<{ url: string; options: RequestInit }> = [];
  const client = new Core.JevDecisionClient({ apiKey: 'unit-only-key', fetch: (async (url, options) => {
    calls.push({ url: String(url), options: options! });
    return Response.json(answer());
  }) as typeof fetch });
  const result = await client.decide(request);
  expect(result).toMatchObject({ status: 'selected', choice: 'ops', confidence: 0.9, model, usage: { inputTokens: 12, outputTokens: 2 } });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe('https://api.typesafe.ai/v1/systemone');
  expect(calls[0]!.options.redirect).toBe('error');
  expect(new Headers(calls[0]!.options.headers).get('authorization')).toBe('Bearer unit-only-key');
  expect(JSON.parse(calls[0]!.options.body as string)).toEqual({ model, state: request.state, questions: {
    selection: { type: 'choice', instructions: { question: request.question }, criteria: { ops: request.candidates[0]!.description, docs: request.candidates[1]!.description } },
  } });
});

test('invalid, unknown, low confidence and wrong-model answers never select a candidate', async () => {
  const replies = [
    { ...answer(), model: 'another-model' }, null, {}, answer('admin'), answer('ops', NaN),
    answer('ops', 0.99, { ops: 0.1, docs: 0.9 }), answer('ops', 0.9, { ops: 0.9, docs: 0.9 }),
    answer('ops', 0.9, { ops: 0.9, admin: 0.1 } as never),
  ];
  for (const reply of replies) {
    const client = new Core.JevDecisionClient({ apiKey: 'unit-only-key', fetch: (async () => Response.json(reply)) as typeof fetch });
    expect(await client.decide(request)).toEqual({ status: 'unavailable', reason: 'invalid_result' });
  }
  const client = new Core.JevDecisionClient({ apiKey: 'unit-only-key', fetch: (async () => Response.json(answer('ops', 0.6))) as typeof fetch });
  expect(await client.decide(request)).toEqual({ status: 'unavailable', reason: 'low_confidence' });
});

test('bounds noncooperative fetch and response bodies and distinguishes cancellation from timeout', async () => {
  const signals: AbortSignal[] = [];
  const never = new Core.JevDecisionClient({ apiKey: 'unit-only-key', fetch: (async (_url, options) => {
    signals.push(options!.signal!); return new Promise(() => {});
  }) as typeof fetch });
  expect(await never.decide({ ...request, timeoutMs: 20 })).toEqual({ status: 'unavailable', reason: 'timeout' });
  expect(signals[0]!.aborted).toBe(true);
  const controller = new AbortController();
  const pending = never.decide({ ...request, signal: controller.signal, timeoutMs: 1_000 });
  controller.abort();
  expect(await pending).toEqual({ status: 'unavailable', reason: 'cancelled' });
  expect(signals.at(-1)!.aborted).toBe(true);
  const before = signals.length;
  expect(await never.decide({ ...request, signal: AbortSignal.abort() })).toEqual({ status: 'unavailable', reason: 'cancelled' });
  expect(signals).toHaveLength(before);
  let cancelled = false;
  const endless = new Core.JevDecisionClient({ apiKey: 'unit-only-key', fetch: (async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(65_537))); }, cancel() { cancelled = true; },
  }))) as typeof fetch });
  expect(await endless.decide(request)).toEqual({ status: 'unavailable', reason: 'invalid_result' });
  expect(cancelled).toBe(true);
  const stalled = new Core.JevDecisionClient({ apiKey: 'unit-only-key', fetch: (async () => new Response(new ReadableStream({
    cancel() { cancelled = true; },
  }))) as typeof fetch });
  cancelled = false;
  expect(await stalled.decide({ ...request, timeoutMs: 20 })).toEqual({ status: 'unavailable', reason: 'timeout' });
  expect(cancelled).toBe(true);
});

test('rejects bad candidate sets before egress and returns no provider errors or keys', async () => {
  let calls = 0;
  const client = new Core.JevDecisionClient({ apiKey: 'unit-only-key', fetch: (async () => { calls++; throw new Error('unit-only-key upstream detail'); }) as typeof fetch });
  for (const candidates of [[], [request.candidates[0], request.candidates[0]], [{ id: '', description: 'invalid' }]]) {
    await expect(client.decide({ ...request, candidates: candidates as never })).rejects.toThrow('candidates');
  }
  await expect(client.decide({ ...request, minimumConfidence: 2 })).rejects.toThrow('minimumConfidence');
  await expect(client.decide({ ...request, state: { secret: 'unit-only-key' } })).rejects.toThrow('credential');
  expect(calls).toBe(0);
  const result = await client.decide(request);
  expect(result).toEqual({ status: 'unavailable', reason: 'provider_error' });
  expect(JSON.stringify(result)).not.toContain('unit-only-key');
  expect(calls).toBe(1);
  for (const endpoint of ['http://api.typesafe.ai/v1/systemone', 'https://user:password@example.com/path', 'https://example.com/path#fragment']) {
    expect(() => new Core.JevDecisionClient({ apiKey: 'unit-only-key', endpoint })).toThrow('endpoint');
  }
});

test('concurrent decisions have independent cancellation', async () => {
  let calls = 0;
  const client = new Core.JevDecisionClient({ apiKey: 'unit-only-key', fetch: (async (_url, options) => {
    if (++calls === 1) return new Promise(() => {});
    const body = JSON.parse(options!.body as string);
    expect(Object.keys(body.questions.selection.criteria)).toEqual(['ops', 'docs']);
    return Response.json(answer());
  }) as typeof fetch });
  const controller = new AbortController();
  const pending = client.decide({ ...request, signal: controller.signal });
  const other = client.decide(request);
  controller.abort();
  expect(await pending).toEqual({ status: 'unavailable', reason: 'cancelled' });
  expect(await other).toMatchObject({ status: 'selected', choice: 'ops' });
  expect(calls).toBe(2);
});
