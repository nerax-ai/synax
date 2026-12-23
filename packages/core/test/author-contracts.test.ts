import { expect, test } from 'bun:test';
import { Synax } from '../src/synax';
import { DefaultDispatcher } from '../src/default-dispatcher';
import { DispatcherRunner } from '../src/dispatcher-runner';
import type { DispatcherContext, GatewayEvent, LanguageRequest, ResourceLeaseScope } from '@synax-ai/sdk';
import { GatewayRejectionError } from '@synax-ai/sdk';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  scope() {
    return this;
  },
  withContext() {
    return this;
  },
};
const provider = { id: 'mock', name: 'mock' };
const member = { providerId: 'mock', provider, modelId: 'model' };

test('rejection object alone rejects before provider execution and keeps retry metadata', async () => {
  const events: GatewayEvent[] = [];
  const runner = new DispatcherRunner({
    providers: new Map([['mock', provider]]),
    groups: new Map([['chat', { id: 'chat', members: [{ provider: 'mock', model: 'model' }] }]]),
    dispatchers: new Map([['default', new DefaultDispatcher()]]),
    logger,
    policies: [
      () => ({
        rejection: { kind: 'capacity_exceeded', reason: 'external capacity', retryAfterMs: 1250, remaining: 0 },
      }),
    ],
    recorders: [
      (event) => {
        events.push(event);
      },
    ],
  });
  let executed = false;
  await expect(
    runner.dispatch('chat', 'language', async () => {
      executed = true;
    }),
  ).rejects.toBeInstanceOf(GatewayRejectionError);
  expect(executed).toBe(false);
  expect(events.at(-1)?.rejection).toMatchObject({ kind: 'capacity_exceeded', retryAfterMs: 1250, remaining: 0 });
});

test('a JavaScript policy using removed flat denial fields fails closed with a migration diagnostic', async () => {
  let executed = false;
  const runner = new DispatcherRunner({
    providers: new Map([['mock', provider]]),
    groups: new Map([['chat', { id: 'chat', members: [{ provider: 'mock', model: 'model' }] }]]),
    dispatchers: new Map([['default', new DefaultDispatcher()]]),
    logger,
    // Simulate an untyped plugin compiled against the removed contract.
    policies: [(() => ({ kind: 'deny', reason: 'not authorized' })) as never],
  });
  await expect(
    runner.dispatch('chat', 'language', async () => {
      executed = true;
    }),
  ).rejects.toThrow('Unsupported flat policy fields');
  expect(executed).toBe(false);
});

test('does not advertise unimplemented standalone capabilities', () => {
  for (const capability of ['embedding', 'image', 'speech', 'video']) {
    expect(capability in Synax.prototype).toBe(false);
  }
});

test('language still forwards image/audio/video parts and records usage without Metrics', async () => {
  const events: GatewayEvent[] = [];
  let captured: LanguageRequest | undefined;
  const synax = new Synax({
    logger,
    providers: [
      {
        ...provider,
        language: {
          async generate(request) {
            captured = request;
            return {
              id: 'reply',
              created: 1,
              model: request.model,
              choices: [],
              usage: { inputTokens: 3, outputTokens: 2 },
            };
          },
          async *stream() {},
          async models() {
            return [];
          },
        },
      },
    ],
    groups: [{ id: 'chat', members: [{ provider: 'mock', model: 'model' }] }],
    recorders: [
      (event) => {
        events.push(event);
      },
    ],
  });
  const messages: LanguageRequest['messages'] = [
    {
      role: 'user',
      content: [
        { type: 'file', data: new Uint8Array([1]), mediaType: 'image/png' },
        { type: 'file', data: new Uint8Array([2]), mediaType: 'audio/wav' },
        { type: 'file', data: new Uint8Array([3]), mediaType: 'video/mp4' },
      ],
    },
  ];
  await synax.language.generate({ model: 'chat', messages });
  expect(captured?.messages).toEqual(messages);
  expect(captured?.model).toBe('model');
  expect(events.find((event) => event.type === 'request:end')?.rawUsage).toEqual({ inputTokens: 3, outputTokens: 2 });
});

test('stream cancellation releases attempt resources even when terminal observation fails', async () => {
  const calls: string[] = [];
  const context: DispatcherContext = {
    requestId: 'cancel',
    capability: 'language',
    state: {},
    logger,
    resourceLeases: [
      () => ({
        kind: 'allow',
        lease: {
          release(reason) {
            calls.push(`release:${reason}`);
          },
          finalize(result) {
            calls.push(`finalize:${result.terminalState}`);
          },
        },
      }),
    ],
    emit(event) {
      if (event.type === 'attempt:end') throw new Error('terminal observer failed');
    },
  };
  const stream = new DefaultDispatcher().dispatchStream(context, [member], async function* () {
    yield 'first';
    yield 'second';
  });
  expect((await stream.next()).value).toBe('first');
  await expect(stream.return()).rejects.toThrow('terminal observer failed');
  await stream.return();
  expect(calls).toEqual(['release:cancelled', 'finalize:cancelled']);
});

test('unsupported standalone capability fails explicitly before any dispatch', async () => {
  const runner = new DispatcherRunner({ providers: new Map(), groups: new Map(), dispatchers: new Map(), logger });
  // Exercise a JavaScript caller bypassing the public type boundary.
  await expect(runner.dispatch('unused', 'image' as 'language', async () => {})).rejects.toThrow(
    'Unsupported capability: image',
  );
});

test('attempt leases remain owned when acquire telemetry fails and release telemetry cannot stop cleanup', async () => {
  const calls: string[] = [];
  const context: DispatcherContext = {
    requestId: 'r',
    groupId: 'chat',
    requestedModel: 'chat',
    capability: 'language',
    logger,
    state: {},
    resourceLeases: [1, 2].map((id) => () => ({
      kind: 'allow' as const,
      lease: {
        id: String(id),
        release() {
          calls.push(`release:${id}`);
        },
        finalize() {
          calls.push(`finalize:${id}`);
        },
      },
    })),
    async emit(event) {
      if (event.type === 'lease' && (event.lease?.leaseId === '2' || event.lease?.phase === 'release'))
        throw new Error('telemetry failed');
    },
  };
  await expect(new DefaultDispatcher().dispatch(context, [member], async () => 'unused')).rejects.toThrow();
  expect(calls).toEqual(['release:2', 'finalize:2', 'release:1', 'finalize:1']);
});

test('lease methods retain their owner, including class private state', async () => {
  const calls: string[] = [];
  class Lease {
    #owner = 'class-lease';
    release() {
      calls.push(`release:${this.#owner}`);
    }
    finalize() {
      calls.push(`finalize:${this.#owner}`);
    }
  }
  const context: DispatcherContext = {
    requestId: 'owner',
    capability: 'language',
    state: {},
    logger,
    resourceLeases: [() => ({ kind: 'allow', lease: new Lease() })],
  };
  await new DefaultDispatcher().dispatch(context, [member], async () => 'ok');
  expect(calls).toEqual(['release:class-lease', 'finalize:class-lease']);
});

for (const scope of ['request', 'attempt', 'stream'] as ResourceLeaseScope[]) {
  test(`${scope}: partial acquisition fails, reverse cleanup continues after release/finalize errors`, async () => {
    const calls: string[] = [];
    const runner = new DispatcherRunner({
      providers: new Map([['mock', provider]]),
      groups: new Map([['chat', { id: 'chat', members: [{ provider: 'mock', model: 'model' }] }]]),
      dispatchers: new Map([['default', new DefaultDispatcher()]]),
      logger,
      resourceLeases: [1, 2, 3].map((id) => (ctx) => {
        if (ctx.scope !== scope) return;
        if (id === 3) throw new Error('acquire failed');
        return {
          kind: 'allow',
          lease: {
            id: String(id),
            release() {
              calls.push(`release:${id}`);
              if (id === 2) throw new Error('release failed');
            },
            finalize() {
              calls.push(`finalize:${id}`);
              if (id === 2) throw new Error('finalize failed');
            },
          },
        };
      }),
    });
    await expect(
      (async () => {
        for await (const _ of runner.dispatchStream('chat', 'language', async function* () {
          yield 'unused';
        })) {
        }
      })(),
    ).rejects.toThrow();
    expect(calls).toEqual(['release:2', 'finalize:2', 'release:1', 'finalize:1']);
  });
}
