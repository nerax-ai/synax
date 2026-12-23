import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { DispatcherRunner } from '../src/dispatcher-runner';
import { DefaultDispatcher } from '../src/default-dispatcher';
import type { Provider, GroupConfig, Dispatcher, Logger, GatewayEvent } from '@synax-ai/sdk';
import { AllCandidatesFailedError, GatewayRejectionError, ProviderExecutionError } from '@synax-ai/sdk';

// ============================================================
// Mock Helpers
// ============================================================

const createMockLogger = (): Logger => {
  const logger: Logger = {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
    scope: mock(() => logger),
    withContext: mock(() => logger),
  };
  return logger;
};

const createMockProvider = (id: string, caps?: Partial<Provider>): Provider => ({
  id,
  name: id,
  protocols: caps?.protocols,
  language: caps?.language,
});

// ============================================================
// DispatcherRunner Tests
// ============================================================

describe('DispatcherRunner', () => {
  let runner: DispatcherRunner;
  let providers: Map<string, Provider>;
  let groups: Map<string, GroupConfig>;
  let dispatchers: Map<string, Dispatcher>;
  let logger: Logger;

  beforeEach(() => {
    logger = createMockLogger();
    providers = new Map();
    groups = new Map();
    dispatchers = new Map();

    // Register default dispatcher
    const defaultDispatcher = new DefaultDispatcher();
    dispatchers.set(defaultDispatcher.name, defaultDispatcher);

    runner = new DispatcherRunner({
      providers,
      groups,
      dispatchers,
      logger,
    });
  });

  describe('language candidate eligibility', () => {
    const request = { model: 'chat', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'a'.repeat(600) }] }],
      tools: [{ type: 'function' as const, name: 'save' }], maxOutputTokens: 32 };
    beforeEach(() => {
      groups.set('chat', { id: 'chat', members: ['a', 'b', 'c'].map(provider => ({ provider, model: provider })) });
      for (const id of ['a', 'b', 'c']) {
        providers.set(id, { ...createMockProvider(id), models: [{ id, name: id,
          capabilities: { tools: id !== 'a', streaming: id !== 'c', jsonSchema: id !== 'c' },
          modalities: { input: ['text'], output: ['text'] }, limits: { context: id === 'b' ? 100 : 2048, output: 64 } }] });
      }
    });

    it('requires one matching member even after enhancement, without an incompatible fallback', async () => {
      const calls: string[] = [];
      const execute = async (provider: Provider) => { calls.push(provider.id); throw new Error('offline'); };
      await expect(runner.dispatch('chat', 'language', execute, { ...request, tools: [] },
        { enhancers: [() => ({ request })] })).rejects.toThrow();
      expect(calls).toEqual(['c']);
      providers.delete('c');
      await expect(runner.dispatch('chat', 'language', execute, request)).rejects.toThrow('No eligible');
      expect(calls).toEqual(['c']);
    });

    it('checks explicit targets, output, schema, input modality, streaming and declared member limits', async () => {
      const execute = mock(async () => true);
      for (const value of [request, { ...request, maxOutputTokens: 65 },
        { ...request, responseFormat: { type: 'json-schema' } },
        { ...request, messages: [{ role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: 'fixture' }] }] }]) {
        await expect(runner.dispatch(value === request ? 'chat/a' : 'chat', 'language', execute, value)).rejects.toThrow('No eligible');
      }
      await expect(runner.dispatchStream('chat', 'language', async function* () { yield 1; }, request).next()).rejects.toThrow('No eligible');
      providers.set('c', createMockProvider('c'));
      groups.get('chat')!.members[2].metadata = { limits: { context: 4096, output: 12 } };
      await expect(runner.dispatch('chat', 'language', execute, request)).rejects.toThrow('No eligible');
      expect(execute).not.toHaveBeenCalled();
      await runner.dispatch('chat', 'language', execute, { ...request, maxOutputTokens: 10 });
      expect(execute).toHaveBeenCalledTimes(1);
      groups.get('chat')!.members[2].metadata!.capabilities = { tools: false };
      await expect(runner.dispatch('chat', 'language', execute, { ...request, maxOutputTokens: 10 })).rejects.toThrow('No eligible');
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it('honors explicit member restrictions alongside provider metadata and checks text input', async () => {
      const execute = mock(async () => true);
      const member = groups.get('chat')!.members[2];
      member.metadata = { capabilities: { tools: false } };
      await expect(runner.dispatch('chat/c', 'language', execute, request)).rejects.toThrow('No eligible');
      member.metadata = { limits: { context: 1000, output: 10 } };
      await expect(runner.dispatch('chat/c', 'language', execute, request)).rejects.toThrow('No eligible');
      member.metadata = { modalities: { input: ['image'] } };
      await expect(runner.dispatch('chat/c', 'language', execute, request)).rejects.toThrow('No eligible');
      expect(execute).not.toHaveBeenCalled();
    });

    it('does not require schema support for plain JSON object output', async () => {
      const value = { ...request, responseFormat: { type: 'json-object' } };
      expect(await runner.dispatch('chat/c', 'language', async p => p.id, value)).toBe('c');
    });

    it('does not let a custom dispatcher execute a filtered provider', async () => {
      const execute = mock(async () => true);
      dispatchers.set('default', {
        name: 'custom',
        dispatch: (ctx, _, run) => run(providers.get('a')!, 'a', undefined, ctx),
        dispatchStream: async function* (ctx, _, run) { yield* run(providers.get('c')!, 'c', undefined, ctx); },
      });
      await expect(runner.dispatch('chat', 'language', execute, request)).rejects.toThrow('ineligible');
      const stream = runner.dispatchStream('chat', 'language', async function* () { yield execute(); }, { ...request, tools: [] });
      await expect(stream.next()).rejects.toThrow('ineligible');
      expect(execute).not.toHaveBeenCalled();
    });

    it('ignores late rate limits from before a successful recovery probe', async () => {
      let now = 1;
      dispatchers.set('default', new DefaultDispatcher({ now: () => now }));
      let release!: () => void;
      let started!: () => void;
      const ready = new Promise<void>(resolve => { started = resolve; });
      const slow = runner.dispatch('chat/a', 'language', async () => {
        await new Promise<void>(resolve => { release = resolve; started(); });
        throw Object.assign(new Error(), { status: 429 });
      });
      await ready;
      await expect(runner.dispatch('chat/a', 'language', async () => {
        throw Object.assign(new Error(), { status: 429 });
      })).rejects.toThrow();
      now += 30_001;
      expect(await runner.dispatch('chat/a', 'language', async () => true)).toBe(true);
      release();
      await expect(slow).rejects.toThrow();
      expect(await runner.dispatch('chat/a', 'language', async () => true)).toBe(true);
    });

    it('shares cooldown across stream and non-stream calls and admits only one recovery probe', async () => {
      let now = 0;
      dispatchers.set('default', new DefaultDispatcher({ now: () => now }));
      let attempts = 0;
      const fail = async (p: Provider) => {
        if (p.id === 'a') { attempts++; throw new Error('Upstream request failed with status 503'); }
        return p.id;
      };
      for (let i = 0; i < 4; i++) expect(await runner.dispatch('chat', 'language', fail)).toBe('b');
      expect(attempts).toBe(3);
      const stream = runner.dispatchStream('chat', 'language', async function* (p) { yield p.id; });
      expect((await stream.next()).value).toBe('b');
      await stream.return();
      now += 30_001;
      const results = await Promise.all([1, 2, 3].map(() => runner.dispatch('chat', 'language', async p => p.id)));
      expect(results.sort()).toEqual(['a', 'b', 'b']);
      expect(await runner.dispatch('chat', 'language', async p => p.id)).toBe('a');
    });

    it('does not cool an upstream after cancellations and never replays partial output', async () => {
      for (let i = 0; i < 4; i++) {
        const controller = new AbortController();
        const generate = async () => {
          controller.abort(new Error('client cancelled'));
          throw new Error('Upstream request failed with status 503');
        };
        await expect(runner.dispatch('chat/a', 'language', generate,
          { model: 'chat/a', messages: [], abortSignal: controller.signal })).rejects.toThrow('client cancelled');
      }
      const calls: string[] = [];
      const stream = runner.dispatchStream('chat', 'language', async function* (p) {
        calls.push(p.id);
        yield 'output';
        throw new Error('Upstream request failed with status 503');
      });
      expect((await stream.next()).value).toBe('output');
      await expect(stream.next()).rejects.toThrow('503');
      expect(calls).toEqual(['a']);
    });

    it('does not trip on client errors, honors rate-limit duration and isolates replacement providers', async () => {
      let now = 1;
      dispatchers.set('default', new DefaultDispatcher({ now: () => now }));
      for (const status of [400, 400, 400, 401, 429]) {
        await expect(runner.dispatch('chat/a', 'language', async () => {
          throw Object.assign(new Error('rejected'), { status, retryAfterMs: 500 });
        })).rejects.toThrow('1 candidate');
      }
      const execute = mock(async () => true);
      await expect(runner.dispatch('chat/a', 'language', execute)).rejects.toThrow('cooling');
      expect(execute).not.toHaveBeenCalled();
      now += 501;
      expect(await runner.dispatch('chat/a', 'language', execute)).toBe(true);
      for (let i = 0; i < 3; i++) await expect(runner.dispatch('chat/a', 'language', async () => {
        throw Object.assign(new Error(), { code: 'ECONNREFUSED' });
      })).rejects.toThrow();
      providers.set('a', createMockProvider('a'));
      expect(await runner.dispatch('chat/a', 'language', execute)).toBe(true);
    });
  });

  describe('dispatch', () => {
    it('should execute successfully with single provider', async () => {
      const provider = createMockProvider('openai');
      providers.set('openai', provider);

      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      const result = await runner.dispatch('chat', 'language', async (p, model) => {
        expect(p.id).toBe('openai');
        expect(model).toBe('gpt-4');
        return { success: true };
      });

      expect(result).toEqual({ success: true });
    });

    it('should failover to second provider when first fails', async () => {
      const provider1 = createMockProvider('openai');
      const provider2 = createMockProvider('anthropic');
      providers.set('openai', provider1);
      providers.set('anthropic', provider2);

      groups.set('chat', {
        id: 'chat',
        members: [
          { provider: 'openai', model: 'gpt-4' },
          { provider: 'anthropic', model: 'claude-3' },
        ],
      });

      let callCount = 0;
      const result = await runner.dispatch('chat', 'language', async (p, model) => {
        callCount++;
        if (p.id === 'openai') {
          throw new Error('OpenAI failed');
        }
        return { provider: p.id, model };
      });

      expect(callCount).toBe(2);
      expect(result).toEqual({ provider: 'anthropic', model: 'claude-3' });
    });

    it('should throw AllCandidatesFailedError when all providers fail', async () => {
      const provider1 = createMockProvider('openai');
      const provider2 = createMockProvider('anthropic');
      providers.set('openai', provider1);
      providers.set('anthropic', provider2);

      groups.set('chat', {
        id: 'chat',
        members: [
          { provider: 'openai', model: 'gpt-4' },
          { provider: 'anthropic', model: 'claude-3' },
        ],
      });

      await expect(
        runner.dispatch('chat', 'language', async () => {
          throw new Error('Provider failed');
        }),
      ).rejects.toThrow('candidate(s) failed');
    });

    it('should collect all errors in AllCandidatesFailedError', async () => {
      const provider1 = createMockProvider('openai');
      const provider2 = createMockProvider('anthropic');
      providers.set('openai', provider1);
      providers.set('anthropic', provider2);

      groups.set('chat', {
        id: 'chat',
        members: [
          { provider: 'openai', model: 'gpt-4' },
          { provider: 'anthropic', model: 'claude-3' },
        ],
      });

      try {
        await runner.dispatch('chat', 'language', async (p) => {
          throw new Error(`${p.id} error`);
        });
        throw new Error('Should have thrown');
      } catch (err) {
        expect((err as Error).constructor.name).toBe('AllCandidatesFailedError');
        const failedError = err as AllCandidatesFailedError;
        expect(failedError.errors).toHaveLength(2);
        expect(failedError.errors[0].providerId).toBe('openai');
        expect(failedError.errors[0].error.message).toBe('openai error');
        expect(failedError.errors[1].providerId).toBe('anthropic');
        expect(failedError.errors[1].error.message).toBe('anthropic error');
      }
    });

    it('should filter providers by required model', async () => {
      const provider1 = createMockProvider('openai');
      const provider2 = createMockProvider('anthropic');
      providers.set('openai', provider1);
      providers.set('anthropic', provider2);

      groups.set('chat', {
        id: 'chat',
        members: [
          { provider: 'openai', model: 'gpt-4' },
          { provider: 'anthropic', model: 'claude-3' },
        ],
      });

      const executedProviders: string[] = [];
      await runner.dispatch('chat/gpt-4', 'language', async (p, model) => {
        executedProviders.push(p.id);
        expect(model).toBe('gpt-4');
        return { success: true };
      });

      // Only openai should be tried (matches gpt-4)
      expect(executedProviders).toEqual(['openai']);
    });

    it('should filter providers by member alias', async () => {
      const provider1 = createMockProvider('openai');
      const provider2 = createMockProvider('anthropic');
      providers.set('openai', provider1);
      providers.set('anthropic', provider2);

      groups.set('chat', {
        id: 'chat',
        members: [
          { id: 'gpt', provider: 'openai', model: 'gpt-4' },
          { alias: 'sonnet', provider: 'anthropic', model: 'claude-3' },
        ],
      });

      const executedProviders: string[] = [];
      await runner.dispatch('chat/sonnet', 'language', async (p, model) => {
        executedProviders.push(p.id);
        expect(model).toBe('claude-3');
        return { success: true };
      });

      expect(executedProviders).toEqual(['anthropic']);
    });

    it('should emit request and attempt recorder events', async () => {
      const events: string[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event.type)],
      });
      const provider = createMockProvider('openai');
      providers.set('openai', provider);
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await runner.dispatch('chat', 'language', async () => ({ ok: true }));

      expect(events).toEqual(['request:start', 'attempt:start', 'attempt:end', 'request:end']);
    });

    it('uses per-invocation request id and recorders', async () => {
      const globalEvents: GatewayEvent[] = [];
      const localEvents: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => globalEvents.push(event)],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await runner.dispatch('chat', 'language', async () => ({ ok: true }), undefined, {
        requestId: 'req-fixed',
        recorders: [(event) => localEvents.push(event)],
      });

      expect(globalEvents.every((event) => event.requestId === 'req-fixed')).toBe(true);
      expect(localEvents.map((event) => event.type)).toEqual([
        'request:start',
        'attempt:start',
        'attempt:end',
        'request:end',
      ]);
    });

    it('rejects structured policy decisions before provider attempts', async () => {
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        policies: [
          () => ({
            rejection: {
              kind: 'throttle',
              policyId: 'rpm',
              reason: 'too many requests',
              retryAfterMs: 500,
              limit: 10,
              used: 10,
              remaining: 0,
            },
          }),
        ],
        recorders: [(event) => events.push(event)],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await expect(runner.dispatch('chat', 'language', async () => ({ ok: true }))).rejects.toThrow(
        GatewayRejectionError,
      );

      expect(events.map((event) => event.type)).toEqual(['request:start', 'request:end']);
      expect(events[1].rejection?.kind).toBe('throttle');
      expect(events[1].rejection?.retryAfterMs).toBe(500);
      expect(events[1].terminalState).toBe('rejected');
    });

    it('propagates structured rejection metadata and request ids', async () => {
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        policies: [
          () => ({
            rejection: {
              kind: 'quota_exceeded',
              policyId: 'quota-5h',
              reason: 'quota exhausted',
              scope: 'caller:user-1',
              resetAt: 123,
              limit: 100,
              used: 100,
              remaining: 0,
              limits: [{ window: '5h', limit: 100, used: 100, remaining: 0, resetAt: 123 }],
            },
          }),
        ],
        recorders: [(event) => events.push(event)],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await expect(
        runner.dispatch('chat', 'language', async () => ({ ok: true }), undefined, { requestId: 'req-quota' }),
      ).rejects.toThrow(GatewayRejectionError);

      const rejection = events.find((event) => event.type === 'request:end')?.rejection;
      expect(rejection).toMatchObject({
        kind: 'quota_exceeded',
        reason: 'quota exhausted',
        requestId: 'req-quota',
        policyId: 'quota-5h',
        scope: 'caller:user-1',
        resetAt: 123,
        limit: 100,
        used: 100,
        remaining: 0,
      });
      expect(rejection?.limits?.[0].window).toBe('5h');
    });

    it('short-circuits without provider attempts', async () => {
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        policies: [
          () => ({
            shortCircuit: {
              value: { cached: true },
              source: 'cache',
              metadata: {
                standardUsage: { totalTokens: { value: 0, source: 'provider_exact', confidence: 'exact' } },
                dataQuality: 'exact',
              },
            },
          }),
        ],
        recorders: [(event) => events.push(event)],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      const result = await runner.dispatch('chat', 'language', async () => {
        throw new Error('provider should not run');
      });

      expect(result).toEqual({ cached: true });
      expect(events.map((event) => event.type)).toEqual(['request:start', 'request:end']);
      expect(events[1].resultSource).toBe('cache');
      expect(events[1].standardUsage?.totalTokens?.value).toBe(0);
    });

    it('runs request and attempt leases around execution', async () => {
      const calls: string[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        resourceLeases: [
          (context) => {
            calls.push(`acquire:${context.scope}:${context.resolvedProvider ?? 'request'}`);
            return {
              kind: 'allow',
              lease: {
                id: `${context.scope}-lease`,
                scope: context.scope,
                release: () => calls.push(`release:${context.scope}:${context.resolvedProvider ?? 'request'}`),
              },
            };
          },
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await runner.dispatch('chat', 'language', async () => ({ ok: true }));

      expect(calls).toEqual([
        'acquire:request:request',
        'acquire:attempt:openai',
        'release:attempt:openai',
        'release:request:request',
      ]);
    });

    it('continues dispatching after policy filters to remaining candidates', async () => {
      const openai = createMockProvider('openai');
      const anthropic = createMockProvider('anthropic');
      providers.set('openai', openai);
      providers.set('anthropic', anthropic);
      groups.set('chat', {
        id: 'chat',
        members: [
          { provider: 'openai', model: 'gpt-4' },
          { provider: 'anthropic', model: 'claude-3' },
        ],
      });
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        policies: [
          (_envelope, candidates) => ({ candidates: candidates.filter((item) => item.providerId === 'anthropic') }),
        ],
      });

      const result = await runner.dispatch('chat', 'language', async (provider) => provider.id);

      expect(result).toBe('anthropic');
    });

    it('returns a capacity rejection when policy removes all candidates', async () => {
      const events: GatewayEvent[] = [];
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        policies: [() => ({ candidates: [] })],
        recorders: [(event) => events.push(event)],
      });

      await expect(runner.dispatch('chat', 'language', async () => ({ ok: true }))).rejects.toThrow(
        GatewayRejectionError,
      );

      expect(events.find((event) => event.type === 'request:end')?.rejection).toMatchObject({
        kind: 'capacity_exceeded',
        scope: 'group:chat',
      });
    });

    it('releases acquired request leases when a later lease rejects', async () => {
      const calls: string[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        resourceLeases: [
          () => ({
            lease: {
              id: 'first',
              scope: 'request',
              release: () => calls.push('release:first'),
            },
          }),
          () => ({
            kind: 'reject',
            rejection: { kind: 'capacity_exceeded', reason: 'full' },
          }),
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await expect(runner.dispatch('chat', 'language', async () => ({ ok: true }))).rejects.toThrow(
        GatewayRejectionError,
      );

      expect(calls).toEqual(['release:first']);
    });

    it('finalizes request and attempt leases even when release throws', async () => {
      const calls: string[] = [];
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event)],
        resourceLeases: [
          (context) => ({
            kind: 'allow',
            lease: {
              id: `${context.scope}-lease`,
              scope: context.scope,
              release: () => {
                calls.push(`release:${context.scope}`);
                throw new Error(`${context.scope} release failed`);
              },
              finalize: ({ terminalState }) => calls.push(`finalize:${context.scope}:${terminalState}`),
            },
          }),
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await runner.dispatch('chat', 'language', async () => ({ ok: true }));

      expect(calls).toEqual([
        'release:attempt',
        'finalize:attempt:success',
        'release:request',
        'finalize:request:success',
      ]);
      expect(
        events
          .filter((event) => event.type === 'lease' && event.lease?.phase === 'finalize')
          .map((event) => event.lease?.scope),
      ).toEqual(['attempt', 'request']);
    });

    it('rejects attempt lease before provider execution', async () => {
      let executed = false;
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event)],
        resourceLeases: [
          (context) =>
            context.scope === 'attempt'
              ? { kind: 'reject', rejection: { kind: 'capacity_exceeded', reason: 'provider full' } }
              : undefined,
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await expect(
        runner.dispatch('chat', 'language', async () => {
          executed = true;
          return { ok: true };
        }),
      ).rejects.toThrow(GatewayRejectionError);

      expect(executed).toBe(false);
      expect(events.find((event) => event.type === 'request:end')?.rejection?.requestId).toEqual(expect.any(String));
    });

    it('fails over when an attempt lease rejects one candidate', async () => {
      const attemptedProviders: string[] = [];
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event)],
        resourceLeases: [
          (context) => {
            if (context.scope !== 'attempt') return undefined;
            if (context.resolvedProvider === 'openai') {
              return { kind: 'reject', rejection: { kind: 'capacity_exceeded', reason: 'openai full' } };
            }
            return { kind: 'allow' };
          },
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      providers.set('anthropic', createMockProvider('anthropic'));
      groups.set('chat', {
        id: 'chat',
        members: [
          { provider: 'openai', model: 'gpt-4' },
          { provider: 'anthropic', model: 'claude-3' },
        ],
      });

      const result = await runner.dispatch('chat', 'language', async (provider, model) => {
        attemptedProviders.push(provider.id);
        return { provider: provider.id, model };
      });

      expect(result).toEqual({ provider: 'anthropic', model: 'claude-3' });
      expect(attemptedProviders).toEqual(['anthropic']);
      expect(
        events
          .filter((event) => event.type === 'lease' && event.lease?.phase === 'acquire')
          .map((event) => [event.resolvedProvider, event.lease?.result]),
      ).toEqual([
        ['openai', 'reject'],
        ['anthropic', 'allow'],
      ]);
      expect(events.filter((event) => event.type === 'attempt:start').map((event) => event.resolvedProvider)).toEqual([
        'anthropic',
      ]);
    });

    it('rejects wait resource leases that do not acquire a lease', async () => {
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event)],
        resourceLeases: [(context) => (context.scope === 'request' ? { kind: 'wait', retryAfterMs: 1 } : undefined)],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await expect(runner.dispatch('chat', 'language', async () => ({ ok: true }))).rejects.toThrow(
        GatewayRejectionError,
      );

      expect(events.find((event) => event.type === 'request:end')?.rejection).toMatchObject({
        kind: 'capacity_exceeded',
        reason: 'request resource lease wait did not acquire a lease',
      });
    });

    it('runs observer response hooks without mutating results', async () => {
      const observed: unknown[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        responseHooks: [
          (context) => {
            observed.push(context.value);
            return { mode: 'observer', annotations: { observed: true } };
          },
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      const result = await runner.dispatch('chat', 'language', async () => ({ ok: true }));

      expect(result).toEqual({ ok: true });
      expect(observed).toEqual([{ ok: true }]);
    });

    it('records response hook failures and releases request leases', async () => {
      const calls: string[] = [];
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        resourceLeases: [
          (context) =>
            context.scope === 'request'
              ? {
                  kind: 'allow',
                  lease: {
                    id: 'request-lease',
                    release: () => calls.push('release:request'),
                    finalize: ({ terminalState, error }) =>
                      calls.push(`finalize:request:${terminalState}:${(error as Error).message}`),
                  },
                }
              : undefined,
        ],
        responseHooks: [
          () => {
            throw new Error('response hook failed');
          },
        ],
        recorders: [(event) => events.push(event)],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await expect(runner.dispatch('chat', 'language', async () => ({ ok: true }))).rejects.toThrow(
        'response hook failed',
      );

      expect(events.find((event) => event.type === 'request:end')?.status).toBe('failure');
      expect(calls).toEqual(['release:request', 'finalize:request:failure:response hook failed']);
    });

    it('applies response hook mutations and marks passthrough downgrade', async () => {
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        responseHooks: [
          () => ({
            value: { safe: true },
            mode: 'mutator',
            passthroughDowngrade: true,
          }),
        ],
        recorders: [(event) => events.push(event)],
      });
      providers.set(
        'openai',
        createMockProvider('openai', {
          protocols: {
            protocols: [{ id: 'openai.chat-completions', capability: 'language' }],
            passthrough: {
              'openai.chat-completions': {
                request: true,
                response: true,
                observers: {
                  timing: true,
                  metadata: true,
                  rawUsage: true,
                  normalizedUsage: true,
                  streamMilestones: true,
                },
              },
            },
          },
        }),
      );
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      const result = await runner.dispatch('chat', 'language', async () => ({ unsafe: true }), undefined, {
        passthroughMode: 'require',
        endpointProtocol: 'openai.chat-completions',
      });

      expect(result).toEqual({ safe: true });
      const requestEnd = events.find((event) => event.type === 'request:end');
      expect(requestEnd?.metadata?.passthroughDowngraded).toBe(true);
      expect(requestEnd?.executionMode).toBe('normalized');
    });

    it('should stamp events and preserve execution usage metadata', async () => {
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event)],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      const result = await runner.dispatch('chat', 'language', async (_provider, _model, _request, context) => {
        if (context) {
          context.state.lastExecutionMetadata = {
            rawUsage: null,
            standardUsage: { totalTokens: { value: 3, source: 'provider_mapped', confidence: 'high' } },
            dataQuality: 'mapped',
            finishReason: 'stop',
          };
        }
        return { ok: true };
      });

      const attemptEnd = events.find((event) => event.type === 'attempt:end');
      const requestEnd = events.find((event) => event.type === 'request:end');

      expect(result).toEqual({ ok: true });
      expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
      expect(events.every((event) => typeof event.eventId === 'string')).toBe(true);
      expect(attemptEnd?.standardUsage?.totalTokens?.value).toBe(3);
      expect(requestEnd?.standardUsage?.totalTokens?.value).toBe(3);
      expect(requestEnd?.resolvedProvider).toBe('openai');
      expect(requestEnd?.resolvedModel).toBe('gpt-4');
      expect(attemptEnd?.finishReason).toBe('stop');
    });

    it('should preserve usage metadata from failed attempts', async () => {
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event)],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await expect(
        runner.dispatch('chat', 'language', async () => {
          throw new ProviderExecutionError('failed after usage', {
            metadata: {
              rawUsage: null,
              standardUsage: { totalTokens: { value: 7, source: 'estimated', confidence: 'low' } },
              dataQuality: 'estimated',
              partial: true,
            },
          });
        }),
      ).rejects.toThrow('candidate(s) failed');

      const attemptEnd = events.find((event) => event.type === 'attempt:end');
      expect(attemptEnd?.status).toBe('failure');
      expect(attemptEnd?.terminalState).toBe('partial');
      expect(attemptEnd?.standardUsage?.totalTokens?.value).toBe(7);
    });

    it('should reject via policy before provider execution', async () => {
      let executed = false;
      const events: string[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(`${event.type}:${event.status ?? 'none'}`)],
        policies: [
          () => {
            throw new Error('policy denied');
          },
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await expect(
        runner.dispatch('chat', 'language', async () => {
          executed = true;
          return {};
        }),
      ).rejects.toThrow('policy denied');
      expect(executed).toBe(false);
      expect(events).toEqual(['request:start:none', 'request:end:failure']);
    });

    it('should continue when a recorder fails', async () => {
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [
          () => {
            throw new Error('recorder failed');
          },
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      const result = await runner.dispatch('chat', 'language', async () => ({ ok: true }));

      expect(result).toEqual({ ok: true });
      expect(logger.warn).toHaveBeenCalled();
    });

    it('should fail before execution when passthrough is required but observers are missing', async () => {
      let executed = false;
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        passthroughMode: 'require',
        endpointProtocol: 'openai.chat-completions',
      });
      providers.set(
        'openai',
        createMockProvider('openai', {
          protocols: {
            protocols: [{ id: 'openai.chat-completions', capability: 'language' }],
            passthrough: {
              'openai.chat-completions': { request: true, response: true },
            },
          },
        }),
      );
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      await expect(
        runner.dispatch('chat', 'language', async () => {
          executed = true;
          return {};
        }),
      ).rejects.toThrow('Passthrough required');
      expect(executed).toBe(false);
    });

    it('should throw error when no providers in group', async () => {
      groups.set('empty', {
        id: 'empty',
        members: [],
      });

      await expect(runner.dispatch('empty', 'language', async () => ({ success: true }))).rejects.toThrow(
        'No valid providers in group: empty',
      );
    });

    it('should throw error when provider not found', async () => {
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'nonexistent', model: 'gpt-4' }],
      });

      await expect(runner.dispatch('chat', 'language', async () => ({ success: true }))).rejects.toThrow(
        'No valid providers in group: chat',
      );
    });

    it('should use custom dispatcher when configured', async () => {
      const provider = createMockProvider('openai');
      providers.set('openai', provider);

      groups.set('chat', {
        id: 'chat',
        use: 'custom-dispatcher',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      const customDispatcher: Dispatcher = {
        name: 'custom-dispatcher',
        dispatch: mock(() => Promise.resolve({ custom: true })) as unknown as Dispatcher['dispatch'],
        dispatchStream: mock(async function* () {}) as unknown as Dispatcher['dispatchStream'],
      };
      dispatchers.set('custom-dispatcher', customDispatcher);

      const result = await runner.dispatch('chat', 'language', async () => ({ success: true }));

      expect(result as unknown).toEqual({ custom: true });
      expect(customDispatcher.dispatch).toHaveBeenCalled();
    });

    it('throws a clear error when no default dispatcher exists for an unconfigured group', async () => {
      const provider = createMockProvider('openai');
      providers.set('openai', provider);
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });
      dispatchers = new Map();
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
      });

      await expect(runner.dispatch('chat', 'language', async () => ({ success: true }))).rejects.toThrow(
        'No dispatcher configured for group chat',
      );
    });
  });

  describe('dispatchStream', () => {
    it('should yield all chunks from successful stream', async () => {
      const provider = createMockProvider('openai');
      providers.set('openai', provider);

      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      async function* streamGenerator() {
        yield { chunk: 1 };
        yield { chunk: 2 };
        yield { chunk: 3 };
      }

      const chunks: number[] = [];
      for await (const chunk of runner.dispatchStream('chat', 'language', streamGenerator)) {
        chunks.push((chunk as { chunk: number }).chunk);
      }

      expect(chunks).toEqual([1, 2, 3]);
    });

    it('should emit request and attempt recorder events for streams', async () => {
      const events: string[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event.type)],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      async function* streamGenerator() {
        yield { chunk: 1 };
      }

      for await (const _ of runner.dispatchStream('chat', 'language', streamGenerator)) {
        // consume stream
      }

      expect(events).toEqual(['request:start', 'attempt:start', 'stream:milestone', 'attempt:end', 'request:end']);
    });

    it('fails over streaming when an attempt lease rejects one candidate', async () => {
      const attemptedProviders: string[] = [];
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event)],
        resourceLeases: [
          (context) => {
            if (context.scope !== 'attempt') return undefined;
            if (context.resolvedProvider === 'openai') {
              return { kind: 'reject', rejection: { kind: 'capacity_exceeded', reason: 'openai stream full' } };
            }
            return { kind: 'allow' };
          },
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      providers.set('anthropic', createMockProvider('anthropic'));
      groups.set('chat', {
        id: 'chat',
        members: [
          { provider: 'openai', model: 'gpt-4' },
          { provider: 'anthropic', model: 'claude-3' },
        ],
      });

      async function* streamGenerator(provider: Provider) {
        attemptedProviders.push(provider.id);
        yield { provider: provider.id };
      }

      const chunks: Array<{ provider: string }> = [];
      for await (const chunk of runner.dispatchStream('chat', 'language', streamGenerator)) {
        chunks.push(chunk as { provider: string });
      }

      expect(chunks).toEqual([{ provider: 'anthropic' }]);
      expect(attemptedProviders).toEqual(['anthropic']);
      expect(
        events
          .filter((event) => event.type === 'lease' && event.lease?.phase === 'acquire')
          .map((event) => [event.resolvedProvider, event.lease?.result]),
      ).toEqual([
        ['openai', 'reject'],
        ['anthropic', 'allow'],
      ]);
      expect(events.filter((event) => event.type === 'attempt:start').map((event) => event.resolvedProvider)).toEqual([
        'anthropic',
      ]);
    });

    it('releases request, stream, and attempt leases when the consumer stops early', async () => {
      const calls: string[] = [];
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event)],
        resourceLeases: [
          (context) => {
            calls.push(`acquire:${context.scope}`);
            return {
              kind: 'allow',
              lease: {
                id: `${context.scope}-lease`,
                release: () => calls.push(`release:${context.scope}`),
              },
            };
          },
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      async function* streamGenerator() {
        yield { chunk: 1 };
        yield { chunk: 2 };
      }

      for await (const _ of runner.dispatchStream('chat', 'language', streamGenerator)) {
        break;
      }

      expect(calls).toEqual([
        'acquire:request',
        'acquire:stream',
        'acquire:attempt',
        'release:attempt',
        'release:stream',
        'release:request',
      ]);
      expect(events.find((event) => event.type === 'attempt:end')?.terminalState).toBe('cancelled');
      expect(events.find((event) => event.type === 'request:end')?.terminalState).toBe('cancelled');
    });

    it('finalizes stream leases even when release throws', async () => {
      const calls: string[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        resourceLeases: [
          (context) =>
            context.scope === 'stream'
              ? {
                  kind: 'allow',
                  lease: {
                    id: 'stream-lease',
                    release: () => {
                      calls.push('release:stream');
                      throw new Error('stream release failed');
                    },
                    finalize: ({ terminalState }) => calls.push(`finalize:stream:${terminalState}`),
                  },
                }
              : undefined,
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      async function* streamGenerator() {
        yield { type: 'text-delta', text: 'hello' };
      }

      for await (const _ of runner.dispatchStream('chat', 'language', streamGenerator)) {
        // consume stream
      }

      expect(calls).toEqual(['release:stream', 'finalize:stream:success']);
    });

    it('runs response hooks with stream completion facts', async () => {
      const observed: Array<{ value: unknown; firstTokenMs?: number; dataQuality?: string }> = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        responseHooks: [
          (context) => {
            observed.push({
              value: context.value,
              firstTokenMs: context.metadata?.firstTokenMs,
              dataQuality: context.metadata?.dataQuality,
            });
          },
        ],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      async function* streamGenerator() {
        yield { type: 'text-delta', text: 'hello' };
      }

      for await (const _ of runner.dispatchStream('chat', 'language', streamGenerator)) {
        // consume stream
      }

      expect(observed).toHaveLength(1);
      expect(observed[0].value).toBeUndefined();
      expect(observed[0].firstTokenMs).toEqual(expect.any(Number));
      expect(observed[0].dataQuality).toBe('unknown');
    });

    it('yields stream short-circuit values without provider attempts', async () => {
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        policies: [
          () => ({
            shortCircuit: {
              value: { type: 'text-delta', text: 'cached' },
              source: 'cache',
              metadata: { dataQuality: 'exact' },
            },
          }),
        ],
        recorders: [(event) => events.push(event)],
      });
      providers.set('openai', createMockProvider('openai'));
      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      const chunks: unknown[] = [];
      for await (const chunk of runner.dispatchStream('chat', 'language', async function* () {
        throw new Error('provider should not stream');
      })) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual([{ type: 'text-delta', text: 'cached' }]);
      expect(events.map((event) => event.type)).toEqual(['request:start', 'request:end']);
      expect(events.find((event) => event.type === 'request:end')?.resultSource).toBe('cache');
    });

    it('should failover to second provider when stream fails', async () => {
      const provider1 = createMockProvider('openai');
      const provider2 = createMockProvider('anthropic');
      providers.set('openai', provider1);
      providers.set('anthropic', provider2);

      groups.set('chat', {
        id: 'chat',
        members: [
          { provider: 'openai', model: 'gpt-4' },
          { provider: 'anthropic', model: 'claude-3' },
        ],
      });

      let attemptCount = 0;

      async function* streamGenerator(p: Provider) {
        attemptCount++;
        if (p.id === 'openai') {
          throw new Error('Stream failed');
        }
        yield { provider: p.id };
      }

      const chunks: unknown[] = [];
      for await (const chunk of runner.dispatchStream('chat', 'language', streamGenerator)) {
        chunks.push(chunk);
      }

      expect(attemptCount).toBe(2);
      expect(chunks).toEqual([{ provider: 'anthropic' }]);
    });

    it('fails instead of mixing providers after a stream has yielded output', async () => {
      const events: GatewayEvent[] = [];
      runner = new DispatcherRunner({
        providers,
        groups,
        dispatchers,
        logger,
        recorders: [(event) => events.push(event)],
      });
      providers.set('openai', createMockProvider('openai'));
      providers.set('anthropic', createMockProvider('anthropic'));
      groups.set('chat', {
        id: 'chat',
        members: [
          { provider: 'openai', model: 'gpt-4' },
          { provider: 'anthropic', model: 'claude-3' },
        ],
      });

      async function* streamGenerator(p: Provider) {
        if (p.id === 'openai') {
          yield { type: 'text-delta', text: 'partial' };
          throw new Error('Stream failed after first token');
        }
        await Bun.sleep(2);
        yield { type: 'text-delta', text: 'ok' };
      }

      const chunks: unknown[] = [];
      await expect(
        (async () => {
          for await (const chunk of runner.dispatchStream('chat', 'language', streamGenerator)) {
            chunks.push(chunk);
          }
        })(),
      ).rejects.toThrow('Stream failed after first token');

      const attemptEnds = events.filter((event) => event.type === 'attempt:end');
      const requestEnd = events.find((event) => event.type === 'request:end');

      expect(chunks).toEqual([{ type: 'text-delta', text: 'partial' }]);
      expect(attemptEnds[0].status).toBe('failure');
      expect(attemptEnds[0].firstTokenMs).toEqual(expect.any(Number));
      expect(attemptEnds).toHaveLength(1);
      expect(requestEnd?.status).toBe('failure');
    });

    it('should throw AllCandidatesFailedError when all streams fail', async () => {
      const provider = createMockProvider('openai');
      providers.set('openai', provider);

      groups.set('chat', {
        id: 'chat',
        members: [{ provider: 'openai', model: 'gpt-4' }],
      });

      async function* failingStream() {
        throw new Error('Stream failed');
      }

      await expect(
        (async () => {
          for await (const _ of runner.dispatchStream('chat', 'language', failingStream)) {
            // consume stream
          }
        })(),
      ).rejects.toThrow('candidate(s) failed');
    });
  });
});

it('request cancellation is final for both dispatch modes, including lease waits', async () => {
  for (const mode of ['stream', 'generate', 'lease']) {
    const abort = new AbortController();
    const calls: string[] = [], released: string[] = [];
    const runner = new DispatcherRunner({
      providers: new Map(['p1', 'p2'].map(id => [id, createMockProvider(id)])),
      groups: new Map([['g', { id: 'g', members: ['p1', 'p2'].map(provider => ({ provider, model: 'm' })) }]]),
      dispatchers: new Map([['default', new DefaultDispatcher()]]), logger: createMockLogger(),
      resourceLeases: [async ctx => {
        if (ctx.scope !== 'attempt') return;
        if (mode === 'lease') setTimeout(() => abort.abort(), 5);
        return { kind: mode === 'lease' ? 'wait' : 'allow', retryAfterMs: 500,
          lease: { id: 'test', release(state) { released.push(state); } } };
      }],
    });
    const request = { abortSignal: abort.signal };
    const execute = (provider: Provider) => {
      calls.push(provider.id);
      abort.abort();
      abort.signal.throwIfAborted();
    };
    const run = async () => {
      if (mode === 'stream') {
        for await (const _ of runner.dispatchStream('g', 'language', async function* (p) { execute(p); yield 1; }, request)) {}
      } else await runner.dispatch('g', 'language', async p => execute(p), request);
    };
    await expect(run()).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toEqual(mode === 'lease' ? [] : ['p1']);
    expect(released).toEqual(['cancelled']);
  }
});
