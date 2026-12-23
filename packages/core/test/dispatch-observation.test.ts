import { expect, test } from 'bun:test';
import type { GatewayEvent, Provider } from '@synax-ai/sdk';
import { noopLogger } from '@nerax-ai/logger';
import { DefaultDispatcher, Synax } from '../src';
import { MemberHealth } from '../src/member-health';

const request = { model: 'chat', messages: [], maxOutputTokens: 16 };
function fixture() {
  let now = 100;
  const events: GatewayEvent[] = [];
  const calls: string[] = [];
  const providers: Provider[] = ['blocked', 'small', 'busy', 'fail', 'ok'].map((id) => ({
    id,
    name: id,
    language: {
      async generate() {
        calls.push(id);
        if (id === 'fail' || id === 'busy')
          throw Object.assign(new Error('private failure'), { status: id === 'busy' ? 429 : 503 });
        return { id: 'reply', model: id, created: 1, choices: [] };
      },
      async *stream() {
        calls.push(id);
        yield { type: 'text-delta' as const, id: 'x', delta: 'secret reply' };
        throw Object.assign(new Error('private failure'), { status: 503 });
      },
      async models() {
        return [];
      },
    },
  }));
  const dispatcher = new DefaultDispatcher({ now: () => now });
  const synax = new Synax({
    logger: noopLogger,
    providers,
    groups: [
      {
        id: 'chat',
        members: providers.map(({ id }) => ({
          model: id,
          provider: id,
          metadata: { limits: { output: id === 'small' ? 8 : 512, context: 1024 } },
        })),
      },
    ],
    dispatchers: [dispatcher],
    policies: [(_e, c) => ({ candidates: c.filter((m) => m.providerId !== 'blocked') })],
    recorders: [
      () => {
        throw Error('recorder unavailable');
      },
      (e) => {
        events.push(e);
      },
    ],
  });
  return { events, calls, providers, synax, dispatcher, advance: () => (now += 30001) };
}
test('after authorization: filtered, cooling and executed candidates stay distinct', async () => {
  const { synax, events, calls } = fixture();
  await expect(synax.language.generate({ ...request, model: 'chat/busy' })).rejects.toThrow();
  events.length = calls.length = 0;
  await synax.language.generate(request);
  expect(calls).toEqual(['fail', 'ok']);
  expect(events.at(-1)?.trace?.skipped.map((s) => [s.provider, s.reason])).toEqual([
    ['small', 'output_limit'],
    ['busy', 'cooldown'],
  ]);
  expect(
    events
      .filter((e) => e.type === 'attempt:end')
      .map((e) => [e.resolvedProvider, e.invokedAt !== undefined, e.failureKind]),
  ).toEqual([
    ['fail', true, 'upstream'],
    ['ok', true, undefined],
  ]);
  expect(JSON.stringify(events)).not.toMatch(/blocked|private failure/);
});
test('preparation failure keeps bounded reasons; cancellation before invocation is not a call', async () => {
  const { synax, events, calls } = fixture();
  await expect(synax.language.generate({ ...request, maxOutputTokens: 600 })).rejects.toThrow();
  expect(events.at(-1)?.trace?.skipped).toHaveLength(4);
  const abort = new AbortController();
  await expect(
    synax.language.generate(
      { ...request, abortSignal: abort.signal },
      {
        recorders: [
          (e) => {
            if (e.type === 'attempt:start') abort.abort();
          },
        ],
      },
    ),
  ).rejects.toThrow();
  expect(events.find((e) => e.type === 'attempt:end')?.invokedAt).toBeUndefined();
  expect(calls).toEqual([]);
});
test('stream interruption after first output is partial and never replays', async () => {
  const { synax, events, calls } = fixture();
  const stream = synax.language.stream(request);
  await stream.next();
  await expect(stream.next()).rejects.toThrow();
  expect(calls).toEqual(['busy']);
  expect(events.find((e) => e.type === 'attempt:end')?.terminalState).toBe('failure');
  expect(events.at(-1)?.trace?.interruptedAfterOutput).toBe(true);
  expect(events.find((e) => e.type === 'attempt:end')?.invokedAt).toBeNumber();
  expect(JSON.stringify(events)).not.toContain('secret reply');
});
test('observations never claim a probe or mutate the cooldown generation', () => {
  let now = 50;
  const h = new MemberHealth(() => now);
  const p = { id: 'p', name: 'p' };
  const view = () => h.snapshot(p, 'm');
  expect(view().state).toBe('unobserved');
  const old = h.begin(p, 'm')!;
  h.begin(p, 'm')!(false, Object.assign(new Error(), { status: 429, retryAfterMs: 20 }));
  expect(view()).toMatchObject({ state: 'cooling', until: 70, lastFailure: 'rate_limit' });
  now = 70;
  for (let i = 0; i < 100; i++) expect(view().state).toBe('ready');
  const cancelled = h.begin(p, 'm')!;
  expect(view().state).toBe('probing');
  expect(h.begin(p, 'm')).toBeUndefined();
  cancelled(false);
  expect(view().state).toBe('ready');
  h.begin(p, 'm')!(true);
  old(false, Object.assign(new Error(), { status: 503 }));
  expect(view()).toMatchObject({ state: 'healthy', lastSuccessAt: 70, failures: 0 });
  expect(h.snapshot({ ...p }, 'm').state).toBe('unobserved');
});

test('diagnostics cap long exclusion lists and never bypass model limits', async () => {
  const { synax, events, calls } = fixture();
  await synax.addGroup({
    id: 'wide',
    members: Array.from({ length: 80 }, (_, i) => ({
      provider: 'ok',
      model: 'choice' + i,
      metadata: { capabilities: { tools: false } },
    })),
  });
  await expect(
    synax.language.generate({ model: 'wide', messages: [], tools: [{ type: 'function', name: 'noop' }] }),
  ).rejects.toThrow();
  expect(events.at(-1)?.trace?.skipped).toHaveLength(64);
  expect(events.at(-1)?.trace?.truncated).toBe(true);
  expect(calls).toEqual([]);
});
test('disabled cooldown is unavailable and diagnostic hooks are optional', async () => {
  const p = fixture().providers.at(-1)!;
  const d = new DefaultDispatcher({ cooldown: false });
  expect(d.observeMember(p, 'ok').state).toBe('unavailable');
  const s = new Synax({
    providers: [p],
    groups: [{ id: 'chat', members: [{ provider: 'ok', model: 'ok' }] }],
    logger: noopLogger,
  });
  expect((await s.language.generate(request)).model).toBe('ok');
});

test('unreadable provider accounting cannot cause a second invocation or escape to a recorder', async () => {
  let count = 0;
  const events: GatewayEvent[] = [];
  const usage = {
    inputTokens: { total: 1 },
    outputTokens: { total: 1 },
    get detail(): string {
      throw Error('sensitive');
    },
  };
  const provider: Provider = {
    id: 'p',
    name: 'p',
    language: {
      async models() {
        return [];
      },
      async *stream() {},
      async generate() {
        count++;
        return { id: 'reply', created: 0, model: 'm', usage, choices: [] } as any;
      },
    },
  };
  const runtime = new Synax({
    logger: noopLogger,
    providers: [provider],
    groups: [
      {
        id: 'chat',
        members: [
          { provider: 'p', model: 'm' },
          { provider: 'p', model: 'other' },
        ],
      },
    ],
    recorders: [
      (e) => {
        events.push(e);
      },
    ],
  });
  try {
    expect((await runtime.language.generate(request)).id).toBe('reply');
    expect(count).toBe(1);
    expect(JSON.stringify(events)).not.toContain('sensitive');
  } finally {
    await runtime.close();
  }
});
