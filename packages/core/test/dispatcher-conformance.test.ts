import { describe, expect, mock, test } from 'bun:test';
import {
  GatewayRejectionError,
  type Dispatcher,
  type GatewayEvent,
  type GatewayExecutionResult,
  type GroupConfig,
  type Logger,
  type Provider,
} from '@synax-ai/sdk';
import { DefaultDispatcher } from '../src/default-dispatcher';
import { DispatcherRunner } from '../src/dispatcher-runner';

interface Harness {
  events: GatewayEvent[];
  providers: Map<string, Provider>;
  groups: Map<string, GroupConfig>;
  runner: DispatcherRunner;
}

function createHarness(deps: Partial<ConstructorParameters<typeof DispatcherRunner>[0]> = {}): Harness {
  const events: GatewayEvent[] = [];
  const providers = deps.providers ?? new Map<string, Provider>();
  const groups = deps.groups ?? new Map<string, GroupConfig>();
  const dispatchers = deps.dispatchers ?? new Map<string, Dispatcher>([['default', new DefaultDispatcher()]]);
  const runner = new DispatcherRunner({
    providers,
    groups,
    dispatchers,
    logger: deps.logger ?? createMockLogger(),
    policies: deps.policies,
    enhancers: deps.enhancers,
    resourceLeases: deps.resourceLeases,
    responseHooks: deps.responseHooks,
    recorders: [...(deps.recorders ?? []), (event) => events.push(event)],
    caller: deps.caller,
    passthroughMode: deps.passthroughMode,
    endpointProtocol: deps.endpointProtocol,
  });
  return { events, providers, groups, runner };
}

function addLanguageGroup(harness: Harness, members: Array<{ provider: string; model: string }>): void {
  for (const member of members) {
    harness.providers.set(member.provider, createProvider(member.provider));
  }
  harness.groups.set('chat', { id: 'chat', members });
}

function createProvider(id: string): Provider {
  return { id, name: id };
}

function createMockLogger(): Logger {
  const logger: Logger = {
    debug: mock(() => {}),
    info: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
    scope: mock(() => logger),
    withContext: mock(() => logger),
  };
  return logger;
}

function requestEnd(events: GatewayEvent[]): GatewayEvent {
  const event = events.find((item) => item.type === 'request:end');
  if (!event) throw new Error('missing request:end event');
  return event;
}

describe('dispatcher conformance', () => {
  test('tries candidates in order and records the successful candidate as the request result', async () => {
    const harness = createHarness();
    addLanguageGroup(harness, [
      { provider: 'openai', model: 'gpt-4' },
      { provider: 'anthropic', model: 'claude-3' },
    ]);
    const attempts: string[] = [];

    const result = await harness.runner.dispatch('chat', 'language', async (provider, model) => {
      attempts.push(provider.id);
      if (provider.id === 'openai') throw new Error('primary failed');
      return { provider: provider.id, model };
    });

    const attemptEnds = harness.events.filter((event) => event.type === 'attempt:end');
    expect(result).toEqual({ provider: 'anthropic', model: 'claude-3' });
    expect(attempts).toEqual(['openai', 'anthropic']);
    expect(attemptEnds.map((event) => [event.resolvedProvider, event.status])).toEqual([
      ['openai', 'failure'],
      ['anthropic', 'success'],
    ]);
    expect(requestEnd(harness.events)).toMatchObject({
      status: 'success',
      resolvedProvider: 'anthropic',
      resolvedModel: 'claude-3',
    });
  });

  test('collapses all candidate gateway rejections into one request-level rejection', async () => {
    const harness = createHarness();
    addLanguageGroup(harness, [
      { provider: 'openai', model: 'gpt-4' },
      { provider: 'anthropic', model: 'claude-3' },
    ]);

    await expect(
      harness.runner.dispatch('chat', 'language', async (provider) => {
        throw new GatewayRejectionError({
          kind: 'throttle',
          reason: `${provider.id} throttled`,
          scope: `provider:${provider.id}`,
        });
      }),
    ).rejects.toThrow(GatewayRejectionError);

    const end = requestEnd(harness.events);
    expect(end.status).toBe('failure');
    expect(end.terminalState).toBe('rejected');
    expect(end.rejection).toMatchObject({
      kind: 'throttle',
      scope: 'group:chat',
      reason: 'All 2 candidate(s) rejected by gateway controls',
    });
    expect((end.rejection?.metadata?.candidateRejections as unknown[] | undefined)?.length).toBe(2);
  });

  test('policy rejection halts before enhancers, leases, and provider execution', async () => {
    const calls: string[] = [];
    const harness = createHarness({
      policies: [() => ({ rejection: { kind: 'deny', reason: 'blocked by policy', policyId: 'authz' } })],
      enhancers: [
        () => {
          calls.push('enhancer');
        },
      ],
      resourceLeases: [
        () => {
          calls.push('lease');
          return { kind: 'allow' };
        },
      ],
    });
    addLanguageGroup(harness, [{ provider: 'openai', model: 'gpt-4' }]);

    await expect(
      harness.runner.dispatch('chat', 'language', async () => {
        calls.push('provider');
        return { ok: true };
      }),
    ).rejects.toThrow(GatewayRejectionError);

    expect(calls).toEqual([]);
    expect(harness.events.map((event) => event.type)).toEqual(['request:start', 'request:end']);
    expect(requestEnd(harness.events)).toMatchObject({
      terminalState: 'rejected',
      rejection: { kind: 'deny', policyId: 'authz', reason: 'blocked by policy' },
    });
  });

  test('runs response hooks in order and records the final response metadata facts', async () => {
    const observed: unknown[] = [];
    const harness = createHarness({
      responseHooks: [
        (context) => {
          observed.push(context.value);
          return {
            value: { step: 1 },
            metadata: {
              standardUsage: { totalTokens: { value: 1, source: 'estimated', confidence: 'low' } },
              dataQuality: 'estimated',
            },
          };
        },
        (context) => {
          observed.push(context.value);
          return {
            value: { step: 2 },
            metadata: {
              standardUsage: { totalTokens: { value: 2, source: 'provider_mapped', confidence: 'high' } },
              dataQuality: 'mapped',
            },
            semanticMutation: true,
          };
        },
      ],
    });
    addLanguageGroup(harness, [{ provider: 'openai', model: 'gpt-4' }]);

    const result = await harness.runner.dispatch('chat', 'language', async () => {
      return {
        gatewayExecutionResult: true,
        value: { step: 0 },
        metadata: {
          standardUsage: { totalTokens: { value: 0, source: 'provider_exact', confidence: 'exact' } },
          dataQuality: 'exact',
        },
      } satisfies GatewayExecutionResult<{ step: number }>;
    });

    const end = requestEnd(harness.events);
    expect(result).toEqual({ step: 2 });
    expect(observed).toEqual([{ step: 0 }, { step: 1 }]);
    expect(end.standardUsage?.totalTokens?.value).toBe(2);
    expect(end.usageQuality).toBe('mapped');
    expect(end.metadata?.passthroughDowngraded).toBe(true);
  });

  test('does not fall back to another provider after streaming output has been yielded', async () => {
    const harness = createHarness();
    addLanguageGroup(harness, [
      { provider: 'openai', model: 'gpt-4' },
      { provider: 'anthropic', model: 'claude-3' },
    ]);
    const attempted: string[] = [];
    const chunks: unknown[] = [];

    await expect(
      (async () => {
        for await (const chunk of harness.runner.dispatchStream('chat', 'language', async function* (provider) {
          attempted.push(provider.id);
          if (provider.id === 'openai') {
            yield { type: 'text-delta', text: 'partial' };
            throw new Error('stream failed after yield');
          }
          yield { type: 'text-delta', text: 'fallback' };
        })) {
          chunks.push(chunk);
        }
      })(),
    ).rejects.toThrow('stream failed after yield');

    expect(attempted).toEqual(['openai']);
    expect(chunks).toEqual([{ type: 'text-delta', text: 'partial' }]);
    expect(harness.events.filter((event) => event.type === 'attempt:end')).toHaveLength(1);
    expect(requestEnd(harness.events)).toMatchObject({ status: 'failure', terminalState: 'failure' });
  });

  test('consumer cancellation releases attempt, stream, and request leases in order', async () => {
    const calls: string[] = [];
    const harness = createHarness({
      resourceLeases: [
        (context) => ({
          kind: 'allow',
          lease: {
            id: `${context.scope}-lease`,
            release: () => {
              calls.push(`release:${context.scope}`);
            },
          },
        }),
      ],
    });
    addLanguageGroup(harness, [{ provider: 'openai', model: 'gpt-4' }]);

    for await (const _chunk of harness.runner.dispatchStream('chat', 'language', async function* () {
      yield { type: 'text-delta', text: 'one' };
      yield { type: 'text-delta', text: 'two' };
    })) {
      break;
    }

    expect(calls).toEqual(['release:attempt', 'release:stream', 'release:request']);
    expect(harness.events.find((event) => event.type === 'attempt:end')?.terminalState).toBe('cancelled');
    expect(requestEnd(harness.events).terminalState).toBe('cancelled');
  });

  test('merges stream finish usage into attempt and request telemetry', async () => {
    const harness = createHarness();
    addLanguageGroup(harness, [{ provider: 'openai', model: 'gpt-4' }]);

    const chunks: unknown[] = [];
    for await (const chunk of harness.runner.dispatchStream('chat', 'language', async function* () {
      yield { type: 'text-delta', text: 'hello' };
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: {
          inputTokens: { total: 2, noCache: 2 },
          outputTokens: { total: 3 },
        },
      };
    })) {
      chunks.push(chunk);
    }

    const attemptEnd = harness.events.find((event) => event.type === 'attempt:end');
    const end = requestEnd(harness.events);
    expect(chunks.map((chunk) => (chunk as { type?: string }).type)).toEqual(['text-delta', 'finish']);
    expect(attemptEnd?.standardUsage?.totalTokens?.value).toBe(5);
    expect(end.standardUsage?.totalTokens?.value).toBe(5);
    expect(end.finishReason).toBe('stop');
    expect(end.firstTokenMs).toEqual(expect.any(Number));
  });
});
