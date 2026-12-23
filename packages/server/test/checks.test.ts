import { test, expect } from 'bun:test';
import { Synax } from '@synax-ai/core';
import { noopLogger } from '@nerax-ai/logger';
import { inspect } from '../src/diagnostics';
import { costs } from '../src/costs';
import { InMemoryTelemetryStore } from '../src/telemetry-store';
import { checkMember, type CheckInput } from '../src/checks';
import type { LanguageRequest } from '@synax-ai/sdk';

function fixture() {
  const calls: LanguageRequest[] = [];
  const store = new InMemoryTelemetryStore();
  let mode = 'good';
  const providers = ['one', 'two'].map((id) => ({
    id,
    name: id,
    language: {
      async models() {
        throw Error('never list upstream models');
      },
      async generate(r: LanguageRequest) {
        calls.push(r);
        if (mode === 'reject') throw Object.assign(Error('private'), { status: 429 });
        if (mode === 'wait')
          await new Promise((_, reject) =>
            r.abortSignal!.addEventListener('abort', () => reject(Error('private')), { once: true }),
          );
        const tool = r.tools && mode === 'good';
        return {
          id: 'x',
          model: id,
          created: 1,
          choices: [
            {
              index: 0,
              finishReason: tool ? 'tool-calls' : 'stop',
              message: {
                role: 'assistant',
                content: tool
                  ? [{ type: 'tool-call', toolCallId: '1', toolName: r.tools![0].name, input: '{"ok":true}' }]
                  : [{ type: 'text', text: r.responseFormat && mode === 'good' ? '{"ok":true}' : 'OK' }],
              },
            },
          ],
        } as any;
      },
      async *stream(r: LanguageRequest) {
        calls.push(r);
        yield { type: 'text-delta', id: 'x', delta: 'OK' } as const;
        if (mode !== 'eof') yield { type: 'finish', finishReason: 'stop' } as any;
      },
    },
  }));
  const group = { id: 'dev', members: providers.map((p) => ({ provider: p.id, model: p.id })) };
  const runtime = new Synax({
    logger: noopLogger,
    providers,
    groups: [group],
    recorders: [
      (e) => {
        store.append(e);
      },
    ],
  });
  const scope = { runtime, store };
  const { revision } = inspect(scope).members[0];
  const input: CheckInput = { group: 'dev', provider: 'one', model: 'one', revision, kind: 'basic', confirmed: true };
  return { scope, input, calls, group, set: (value: string) => (mode = value) };
}
test('local validation never probes; unconfirmed, unauthorized or changed targets never call', async () => {
  const { scope, input, calls, group } = fixture();
  expect((await checkMember(scope, { ...input, kind: 'configuration', confirmed: false })).status).toBe('configured');
  expect((await checkMember(scope, { ...input, kind: 'connection', confirmed: false })).status).toBe('unverified');
  expect((await checkMember(scope, { ...input, confirmed: false })).status).toBe('confirmation_required');
  expect(
    (
      await checkMember(
        { ...scope, authorization: { groups: { dev: { models: { one: { callerIds: ['other'] } } } } } },
        input,
      )
    ).status,
  ).toBe('unavailable');
  await expect(checkMember(scope, { ...input, url: 'https://example.test' } as any)).rejects.toThrow();
  scope.runtime.addGroup({ ...group });
  expect((await checkMember(scope, input)).status).toBe('stale');
  expect(calls).toHaveLength(0);
});
test('real replies required for each capability, EOF and ordinary text are not success; no retry', async () => {
  const { scope, input, calls, set } = fixture();
  for (const kind of ['basic', 'stream', 'tools', 'structured'] as const)
    expect((await checkMember(scope, { ...input, kind })).status).toBe('passed');
  set('eof');
  for (const kind of ['stream', 'tools', 'structured'] as const)
    expect((await checkMember(scope, { ...input, kind })).status).toBe('invalid_response');
  set('reject');
  expect((await checkMember(scope, input)).status).toBe('rate_limit');
  expect((await checkMember(scope, input)).status).toBe('cooling');
  expect(calls.map((c) => c.model)).toEqual(Array(8).fill('one'));
  expect(inspect(scope).requests.every((r) => r.validation)).toBe(true);
  expect(costs(scope, { traffic: 'business' }).rows).toHaveLength(0);
  expect(costs(scope, { traffic: 'validation' }).rows[0].calls).toBe(8);
});
test('in-flight duplicates and cancelled requests cannot trigger another provider', async () => {
  const { scope, input, calls, set } = fixture();
  set('wait');
  const controller = new AbortController();
  const pending = checkMember(scope, input, controller.signal);
  await Bun.sleep(10);
  expect((await checkMember(scope, input)).status).toBe('busy');
  controller.abort();
  expect((await pending).status).toBe('cancelled');
  expect((await checkMember(scope, input, controller.signal)).status).toBe('cancelled');
  expect(calls.length).toBe(1);
});

test('timeout propagates to provider; capability exclusion is not a trial', async () => {
  const { scope, input, calls, set, group } = fixture();
  set('wait');
  expect((await checkMember(scope, input, undefined, undefined, 30)).status).toBe('timeout');
  expect(calls[0].abortSignal?.aborted).toBe(true);
  await Bun.sleep(5);
  scope.runtime.addGroup({
    ...group,
    members: group.members.map((m) => ({ ...m, metadata: { capabilities: { tools: false } } })),
  });
  const revision = inspect(scope).members[0].revision;
  expect((await checkMember(scope, { ...input, revision, kind: 'tools' })).status).toBe('unsupported');
  expect(calls.length).toBe(1);
});
