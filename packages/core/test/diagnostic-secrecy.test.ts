import { expect, test } from 'bun:test';
import { AllCandidatesFailedError, type GatewayEvent, type LanguageStreamPart, type Provider } from '@synax-ai/sdk';
import { Synax } from '../src/synax';

const request = { model: 'chat', messages: [] };
const chunk: LanguageStreamPart = { type: 'text-delta', id: 'part', delta: 'hello' };

function fixture(secret: string, fallback = false, partial = false, cleanupFails = false) {
  const original = new Error(secret);
  original.name = secret;
  const logs: string[] = [];
  const events: GatewayEvent[] = [];
  const finalized: unknown[] = [];
  const releases: string[] = [];
  let fallbackCalls = 0;
  const logger = {
    debug() {},
    info() {},
    warn(message: string) {
      logs.push(message);
    },
    error(message: string) {
      logs.push(message);
    },
    scope() {
      return this;
    },
    withContext() {
      return this;
    },
  };
  const providers: Provider[] = [
    {
      id: 'mock',
      name: 'mock',
      language: {
        async generate() {
          throw original;
        },
        async *stream() {
          if (partial) yield chunk;
          throw original;
        },
        async models() {
          return [];
        },
      },
    },
  ];
  if (fallback)
    providers.push({
      id: 'backup',
      name: 'backup',
      language: {
        async generate() {
          fallbackCalls++;
          return { id: 'reply', model: 'model', created: 1, choices: [] };
        },
        async *stream() {
          fallbackCalls++;
          yield chunk;
        },
        async models() {
          return [];
        },
      },
    });
  const synax = new Synax({
    logger,
    providers,
    groups: [{ id: 'chat', members: providers.map((provider) => ({ provider: provider.id, model: 'model' })) }],
    recorders: [
      () => {
        if (cleanupFails) throw original;
      },
      (event) => {
        events.push(event);
      },
    ],
    resourceLeases: [
      (context) => ({
        kind: 'allow',
        lease: {
          release() {
            releases.push(context.scope);
            if (cleanupFails) throw original;
          },
          finalize(result) {
            finalized.push(result.error);
            if (cleanupFails) throw original;
          },
        },
      }),
    ],
  });
  return { synax, original, logs, events, finalized, releases, fallbackCalls: () => fallbackCalls };
}

for (const secret of ['apiKey=synthetic-private-key', 'syntheticBareCredentialValue938']) {
  for (const mode of ['generate', 'stream'] as const) {
    test(`${mode} automatic diagnostics omit assigned and bare secrets; private failure remains intact (${secret.startsWith('apiKey')})`, async () => {
      const f = fixture(secret, false, mode === 'stream', true);
      if (mode === 'generate') {
        let thrown: unknown;
        try {
          await f.synax.language.generate(request);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(AllCandidatesFailedError);
        expect((thrown as AllCandidatesFailedError).errors[0].error).toBe(f.original);
      } else {
        const stream = f.synax.language.stream(request);
        expect((await stream.next()).value).toEqual(chunk);
        await expect(stream.next()).rejects.toBe(f.original);
      }
      expect(f.original.message).toBe(secret);
      expect(f.finalized).toContain(f.original);
      expect(f.releases).toEqual(mode === 'stream' ? ['attempt', 'stream', 'request'] : ['attempt', 'request']);
      expect(f.events.filter((event) => event.type === 'request:end')).toHaveLength(1);
      expect(f.events.find((event) => event.type === 'attempt:end')?.status).toBe('failure');
      expect(f.logs.length).toBeGreaterThan(0);
      expect(JSON.stringify(f.logs)).not.toContain(secret);
      expect(JSON.stringify(f.events)).not.toContain(secret);
    });
  }
}

for (const mode of ['generate', 'stream'] as const) {
  test(`${mode} retains candidate fallback without exposing the original exception`, async () => {
    const secret = 'syntheticBareCredentialValue938';
    const f = fixture(secret, true);
    if (mode === 'generate') expect((await f.synax.language.generate(request)).id).toBe('reply');
    else expect(await Array.fromAsync(f.synax.language.stream(request))).toEqual([chunk]);
    expect(f.fallbackCalls()).toBe(1);
    expect(f.finalized).toContain(f.original);
    expect(f.events.find((event) => event.type === 'request:end')?.status).toBe('success');
    expect(JSON.stringify({ logs: f.logs, events: f.events })).not.toContain(secret);
  });
}

test('stream failure after output keeps original identity and does not fall back', async () => {
  const f = fixture('syntheticBareCredentialValue938', true, true);
  const stream = f.synax.language.stream(request);
  expect((await stream.next()).value).toEqual(chunk);
  await expect(stream.next()).rejects.toBe(f.original);
  expect(f.fallbackCalls()).toBe(0);
  expect(JSON.stringify({ logs: f.logs, events: f.events })).not.toContain(f.original.message);
});
