import { expect, test } from 'bun:test';
import { noopLogger } from '@nerax-ai/logger';
import { Synax } from '@synax-ai/core';
import { diagnosticsSchema, inspect } from '../src/diagnostics';
import { InMemoryTelemetryStore } from '../src/telemetry-store';

test('management trace differentiates cooldown, capability, pre-output failover and interruption', async () => {
  const store = new InMemoryTelemetryStore();
  const calls: string[] = [];
  const providers = ['small', 'busy', 'fail', 'ok'].map((id) => ({
    id,
    name: id,
    language: {
      async generate() {
        throw Error();
      },
      async models() {
        return [];
      },
      async *stream() {
        calls.push(id);
        if (id !== 'ok') throw Object.assign(new Error('private'), { status: id === 'busy' ? 429 : 503 });
        yield { type: 'text-delta' as const, id: 'x', delta: 'private' };
        if (calls.length > 2) throw Error('private');
        yield { type: 'finish' as const, finishReason: 'stop' as const };
      },
    },
  }));
  const runtime = new Synax({
    providers,
    logger: noopLogger,
    groups: [
      {
        id: 'chat',
        members: providers.map(({ id }) => ({
          model: id,
          provider: id,
          metadata: { limits: { output: id === 'small' ? 2 : 512, context: 1024 } },
        })),
      },
    ],
    recorders: [
      (e) => {
        store.append(e);
      },
    ],
  });
  const scope = { runtime, store };
  const run = (requestId: string, model = 'chat') =>
    Array.fromAsync(runtime.language.stream({ model, messages: [], maxOutputTokens: 16 }, { requestId }));
  try {
    await expect(run('prime', 'chat/busy')).rejects.toThrow();
    calls.length = 0;
    await run('first');
    const report = inspect(scope, { requestId: 'first' });
    expect(report.requests[0]).toMatchObject({
      attempts: 2,
      fallbacks: 1,
      model: 'ok',
      firstTokenMs: expect.any(Number),
    });
    expect(report.requests[0].steps?.map((s) => s.reason)).toEqual(['output_limit', 'cooldown', 'upstream', 'success']);
    expect(JSON.stringify(report)).not.toContain('private');
    expect(inspect(scope).members[1].state).toBe('cooling');
    expect(calls).toEqual(['fail', 'ok']);
    await expect(run('second', 'chat/ok')).rejects.toThrow();
    const list = inspect(scope, { limit: 1 });
    expect(list.requests[0].status).toBe('interrupted');
    expect(list.requests[0].steps).toBeUndefined();
    expect(inspect(scope, { before: list.next }).requests[0].id).toBe('first');
    store.append({ type: 'request:end', timestamp: Date.now(), requestId: 'first', groupId: 'other' });
    expect(inspect(scope, { requestId: 'first' }).requests).toHaveLength(0);
  } finally {
    await runtime.close();
  }
});

test('tool diagnostics count output calls, not argument fragments or results, before pagination', async () => {
  const store = new InMemoryTelemetryStore();
  let interrupted = false;
  const usage = {
    inputTokens: { total: 6, cacheRead: 0, noCache: 6, cacheWrite: undefined },
    outputTokens: { total: 2, reasoning: 1 },
  };
  const runtime = new Synax({
    logger: noopLogger,
    groups: [{ id: 'chat', members: [{ provider: 'p', model: 'm' }] }],
    recorders: [
      (event) => {
        store.append(event);
      },
    ],
    providers: [
      {
        id: 'p',
        name: 'p',
        language: {
          async models() {
            return [];
          },
          async generate() {
            return {
              model: 'm',
              id: 'r',
              created: 0,
              usage,
              choices: [
                {
                  index: 0,
                  finishReason: 'tool-calls',
                  message: {
                    role: 'assistant',
                    content: [
                      {
                        type: 'tool-result',
                        toolName: 'ignore',
                        toolCallId: 'private-id',
                        output: { type: 'text', value: 'private-result' },
                      },
                      ...Array.from({ length: 20 }, (_, i) => ({
                        type: 'tool-call' as const,
                        toolName: i === 0 ? '<private>' : i === 1 ? 'sk-private123456' : 'lookup',
                        toolCallId: 'private-id-' + i,
                        input: 'private-argument',
                      })),
                    ],
                  },
                },
              ],
            };
          },
          async *stream() {
            for (const id of ['a', 'b']) {
              yield { type: 'tool-input-start', id, toolName: 'verify' };
              yield { type: 'tool-input-delta', id, delta: 'private-' };
              if (interrupted) throw Error('private');
              yield { type: 'tool-input-delta', id, delta: 'argument' };
              yield { type: 'tool-input-end', id };
            }
            yield { type: 'finish', finishReason: 'tool-calls', usage };
          },
        },
      },
    ],
  });
  const scope = { runtime, store };
  try {
    const input = { model: 'chat', messages: [] };
    await runtime.language.generate(input, { requestId: 'gen', endpointProtocol: 'openai.chat-completions' });
    await Array.fromAsync(runtime.language.stream(input, { requestId: 'sse', endpointProtocol: 'anthropic.messages' }));
    interrupted = true;
    await expect(Array.fromAsync(runtime.language.stream(input, { requestId: 'interrupted' }))).rejects.toThrow();
    expect(inspect(scope, { requestId: 'interrupted' }).requests[0].toolCalls).toBeUndefined();
    for (const [id, reason] of [
      ['legacy', 'tool-calls'],
      ['plain', 'stop'],
    ]) {
      store.append({
        type: 'request:end',
        requestId: id,
        timestamp: Date.now(),
        groupId: 'chat',
        finishReason: reason,
      });
    }
    const page = inspect(scope, { output: 'tools', limit: 1 });
    expect(page.requests[0].id).toBe('legacy');
    expect(page.requests[0].toolCalls).toBeUndefined();
    const next = inspect(scope, { output: 'tools', before: page.next });
    expect(next.requests.map((r) => r.id)).toEqual(['sse', 'gen']);
    expect(next.requests[0]).toMatchObject({
      finishReason: 'tool-calls',
      stream: true,
      protocol: 'anthropic.messages',
      toolCalls: { count: 2, names: ['verify', 'verify'] },
    });
    expect(next.requests[1]).toMatchObject({ stream: false, toolCalls: { count: 20 } });
    expect(next.requests[1].toolCalls!.names).toEqual(Array(15).fill('lookup'));
    expect(inspect(scope, { output: 'tools', group: 'other' }).requests).toEqual([]);
    const report = diagnosticsSchema.parse(inspect(scope, { requestId: 'gen' }));
    expect(report.requests[0].steps?.[0]).toMatchObject({
      finishReason: 'tool-calls',
      usage: { input: 6, output: 2, total: 8, cacheRead: 0, reasoning: 1 },
    });
    expect(JSON.stringify([report, store.query({ since: 0 })])).not.toContain('private');
  } finally {
    await runtime.close();
  }
});
