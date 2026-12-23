import { expect, test } from 'bun:test';
import { Synax } from '../src';
import type { Provider, DecisionProvider } from '@synax-ai/sdk';

const request = { model: 'gate', state: { ticket: 1 }, instructions: 'Needs review?' };
const ok = {
  status: 'answered',
  model: 'judge',
  answers: {
    answer: { type: 'boolean', value: false, probabilities: { true: 0.03, false: 0.97 } },
  },
} as const;
const provider = (id: string, ask: DecisionProvider['askBatch']): Provider => ({
  id,
  name: id,
  decision: { askBatch: ask },
});
function host(local: DecisionProvider['askBatch'], remote: DecisionProvider['askBatch'], threshold = 0.8) {
  return new Synax({
    providers: [provider('local', local), provider('remote', remote)],
    groups: [
      {
        id: 'gate',
        options: { minimumConfidence: threshold },
        members: [
          { id: 'first', provider: 'local', model: 'judge', metadata: { limits: { context: 512, output: 16 } } },
          { id: 'second', provider: 'remote', model: 'judge' },
        ],
      },
    ],
  });
}

test('decision group uses only authorized fallback and is not listed as a chat model', async () => {
  let paid = 0;
  const s = host(
    async () => ({ status: 'unavailable', reason: 'service_unavailable' }),
    async () => {
      paid++;
      return ok;
    },
  );
  expect(s.listModels()).toEqual([]);
  expect(s.listModelCatalog().find((x) => x.id === 'gate/first')).toMatchObject({
    capability: 'decision',
    metadata: { limits: { context: 512 } },
  });
  expect(await s.decision.askBoolean(request)).toMatchObject({ status: 'unavailable' });
  expect(paid).toBe(0);
  expect(await s.decision.askBoolean({ ...request, allowedFallbacks: ['remote'] })).toMatchObject({
    status: 'answered',
    provider: 'remote',
    answers: { answer: { value: false } },
  });
  expect(paid).toBe(1);
  await s.close();
});

test('a missing primary, low confidence, cancellation and invalid answers never silently select another endpoint', async () => {
  let paid = 0;
  const s = host(
    async () => ok,
    async () => {
      paid++;
      return ok;
    },
    0.99,
  );
  const q = { ...request, allowedFallbacks: ['remote'] };
  expect(await s.decision.askBoolean(q)).toMatchObject({ reason: 'low_confidence' });
  expect(await s.decision.askBoolean({ ...q, signal: AbortSignal.abort() })).toMatchObject({ reason: 'cancelled' });
  await s.markProviderRemoved('local');
  expect(await s.decision.askBoolean(request)).toMatchObject({ status: 'unavailable' });
  expect(paid).toBe(0);
  await s.close();
});

test('a decision deadline interrupts a noncooperative upstream without sending to a fallback', async () => {
  let paid = 0;
  const s = host(
    async () => new Promise(() => {}),
    async () => {
      paid++;
      return ok;
    },
  );
  expect(await s.decision.askBoolean({ ...request, timeoutMs: 20, allowedFallbacks: ['remote'] })).toMatchObject({
    reason: 'timeout',
  });
  expect(paid).toBe(0);
  await s.close();
});

test('no implicit fallback for thrown errors or a denied request; overrides can only tighten', async () => {
  let paid = 0;
  const s = host(
    async () => {
      throw new Error('private upstream message');
    },
    async () => {
      paid++;
      return ok;
    },
  );
  expect(await s.decision.askBoolean({ ...request, allowedFallbacks: ['remote'] })).toEqual({
    status: 'unavailable',
    reason: 'provider_error',
  });
  expect(paid).toBe(0);
  await s.close();
  const denied = new Synax({
    providers: [
      provider('a', async () => {
        paid++;
        return ok;
      }),
    ],
    groups: [{ id: 'gate', members: [{ provider: 'a', model: 'judge' }] }],
    policies: [() => ({ rejection: { kind: 'throttle', reason: 'blocked' } })],
  });
  expect(await denied.decision.askBoolean(request)).toHaveProperty('status', 'unavailable');
  expect(paid).toBe(0);
  await denied.close();
});

test('single choice and score share a batch facade; explicit member is pinned', async () => {
  const s = host(
    async () => {
      throw new Error('unexpected');
    },
    async ({ questions }) => {
      const q = questions.answer;
      if (q.type === 'boolean') return ok;
      return {
        status: 'answered',
        model: 'judge',
        answers: {
          answer:
            q.type === 'choice'
              ? { type: 'choice', value: 'docs', confidence: 0.9, probabilities: { docs: 1 } }
              : { type: 'score', value: 0.9, confidence: 0.9, probabilities: { 0: 0.1, 1: 0.9 } },
        },
      };
    },
  );
  const q = { ...request, model: 'gate/second' };
  expect(await s.decision.askChoice({ ...q, criteria: { docs: 'Docs' } })).toMatchObject({
    provider: 'remote',
    answers: { answer: { value: 'docs' } },
  });
  expect(await s.decision.askScore({ ...q, criteria: ['no', 'yes'] })).toMatchObject({
    answers: { answer: { value: 0.9 } },
  });
  expect(await s.decision.askBoolean({ ...q, minimumConfidence: 0.999 })).toHaveProperty('reason', 'low_confidence');
  await s.close();
});

test('an approved fallback still requires an actual temporary failure from the primary', async () => {
  let paid = 0;
  const remote = async () => {
    paid++;
    return ok;
  };
  const q = { ...request, allowedFallbacks: ['remote'] };
  const filtered = new Synax({
    providers: [provider('local', async () => ok), provider('remote', remote)],
    groups: [{ id: 'gate', members: ['local', 'remote'].map((provider) => ({ provider, model: 'judge' })) }],
    policies: [(_, members) => ({ candidates: members.filter((m) => m.providerId !== 'local') })],
  });
  try {
    expect(await filtered.decision.askBoolean(q)).toHaveProperty('status', 'unavailable');
    expect(paid).toBe(0);
  } finally {
    await filtered.close();
  }
});

test('a malformed provider reply must not be retried by the dispatcher', async () => {
  let paid = 0;
  const s = host(
    async () => null as never,
    async () => {
      paid++;
      return ok;
    },
  );
  try {
    expect(await s.decision.askBoolean({ ...request, allowedFallbacks: ['remote'] })).toHaveProperty(
      'reason',
      'invalid_result',
    );
    expect(paid).toBe(0);
  } finally {
    await s.close();
  }
});
