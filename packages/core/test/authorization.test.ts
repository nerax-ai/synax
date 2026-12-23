import { describe, expect, test } from 'bun:test';
import { DispatcherRunner } from '../src/dispatcher-runner';
import { DefaultDispatcher } from '../src/default-dispatcher';
import { createAuthorizationPolicy } from '../src/authorization';
import { GatewayRejectionError } from '@synax-ai/sdk';
import type { Dispatcher, GroupConfig, Logger, Provider } from '@synax-ai/sdk';

const logger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  scope() {
    return logger;
  },
  withContext() {
    return logger;
  },
};

function createRunner(input: {
  providers: Map<string, Provider>;
  groups: Map<string, GroupConfig>;
  dispatchers?: Map<string, Dispatcher>;
}) {
  return new DispatcherRunner({
    providers: input.providers,
    groups: input.groups,
    dispatchers: input.dispatchers ?? new Map([['default', new DefaultDispatcher()]]),
    logger,
    policies: [
      createAuthorizationPolicy({
        groups: {
          coding: {
            callerIds: ['alice'],
            models: {
              sonnet: { callerIds: ['alice'] },
              gpt: { callerIds: ['bob'] },
            },
          },
        },
      }),
    ],
  });
}

describe('createAuthorizationPolicy', () => {
  test('allows authorized callers and preserves dispatcher execution', async () => {
    const providers = new Map<string, Provider>([['anthropic', { id: 'anthropic', name: 'Anthropic' }]]);
    const groups = new Map<string, GroupConfig>([
      ['coding', { id: 'coding', members: [{ id: 'sonnet', provider: 'anthropic', model: 'claude-sonnet' }] }],
    ]);
    const runner = createRunner({ providers, groups });

    const result = await runner.dispatch(
      'coding/sonnet',
      'language',
      async (_provider, model) => ({ model }),
      undefined,
      { caller: { id: 'alice', source: 'server_authenticated' } },
    );

    expect(result).toEqual({ model: 'claude-sonnet' });
  });

  test('rejects unauthorized group callers before provider execution', async () => {
    let executed = false;
    const providers = new Map<string, Provider>([['anthropic', { id: 'anthropic', name: 'Anthropic' }]]);
    const groups = new Map<string, GroupConfig>([
      ['coding', { id: 'coding', members: [{ id: 'sonnet', provider: 'anthropic', model: 'claude-sonnet' }] }],
    ]);
    const runner = createRunner({ providers, groups });

    await expect(
      runner.dispatch(
        'coding',
        'language',
        async () => {
          executed = true;
          return {};
        },
        undefined,
        { caller: { id: 'mallory', source: 'server_authenticated' } },
      ),
    ).rejects.toThrow(GatewayRejectionError);
    expect(executed).toBe(false);
  });

  test('rejects unauthorized precise group/model callers before provider execution', async () => {
    let executed = false;
    const providers = new Map<string, Provider>([['openai', { id: 'openai', name: 'OpenAI' }]]);
    const groups = new Map<string, GroupConfig>([
      ['coding', { id: 'coding', members: [{ id: 'gpt', provider: 'openai', model: 'gpt-4.1' }] }],
    ]);
    const runner = createRunner({ providers, groups });

    await expect(
      runner.dispatch(
        'coding/gpt',
        'language',
        async () => {
          executed = true;
          return {};
        },
        undefined,
        { caller: { id: 'alice', source: 'server_authenticated' } },
      ),
    ).rejects.toThrow('not authorized for model');
    expect(executed).toBe(false);
  });

  test('filters model-denied candidates for group-only requests before dispatch', async () => {
    const executedModels: string[] = [];
    const providers = new Map<string, Provider>([
      ['anthropic', { id: 'anthropic', name: 'Anthropic' }],
      ['openai', { id: 'openai', name: 'OpenAI' }],
    ]);
    const groups = new Map<string, GroupConfig>([
      [
        'coding',
        {
          id: 'coding',
          members: [
            { id: 'sonnet', provider: 'anthropic', model: 'claude-sonnet' },
            { id: 'gpt', provider: 'openai', model: 'gpt-4.1' },
          ],
        },
      ],
    ]);
    const runner = new DispatcherRunner({
      providers,
      groups,
      dispatchers: new Map([['default', new DefaultDispatcher()]]),
      logger,
      policies: [
        createAuthorizationPolicy({
          groups: {
            coding: {
              callerIds: ['bob'],
              models: {
                sonnet: { callerIds: ['alice'] },
                gpt: { callerIds: ['bob'] },
              },
            },
          },
        }),
      ],
    });

    const result = await runner.dispatch(
      'coding',
      'language',
      async (_provider, model) => {
        executedModels.push(model);
        return { model };
      },
      undefined,
      { caller: { id: 'bob', source: 'server_authenticated' } },
    );

    expect(result).toEqual({ model: 'gpt-4.1' });
    expect(executedModels).toEqual(['gpt-4.1']);
  });

  test('applies group authorization rules case-insensitively', async () => {
    let executed = false;
    const providers = new Map<string, Provider>([['anthropic', { id: 'anthropic', name: 'Anthropic' }]]);
    const groups = new Map<string, GroupConfig>([
      ['coding', { id: 'coding', members: [{ id: 'sonnet', provider: 'anthropic', model: 'claude-sonnet' }] }],
    ]);
    const runner = createRunner({ providers, groups });

    await expect(
      runner.dispatch(
        'Coding',
        'language',
        async () => {
          executed = true;
          return {};
        },
        undefined,
        { caller: { id: 'mallory', source: 'server_authenticated' } },
      ),
    ).rejects.toThrow(GatewayRejectionError);
    expect(executed).toBe(false);
  });
});
