import type { DeclarativePlugin } from '@nerax-ai/plugin';
import type { Dispatcher, Provider, SynaxContributionHostContext } from '@synax-ai/sdk';
import manifest from './manifest.json';

// Dependency-free install fixture: the real Registry validates this module on activation.
export default {
  manifest,
  setup(ctx) {
    ctx.bind({
      type: 'provider',
      id: 'mock-provider',
      factory: async (_options, host: SynaxContributionHostContext<Provider>) => ({
        id: host.instanceId,
        name: 'Mock Provider',
        language: {
          generate: async () => ({
            id: 'mock',
            created: 0,
            model: 'mock',
            choices: [{ index: 0, message: { role: 'assistant', content: 'mock response' }, finishReason: 'stop' }],
          }),
          stream: async function* () {
            yield { type: 'text-delta' as const, id: '1', delta: 'mock' };
          },
          models: async () => [],
        },
      }),
    });
    ctx.bind({
      type: 'dispatcher',
      id: 'mock-dispatcher',
      factory: async (_options, host: SynaxContributionHostContext<Dispatcher>) => ({
        name: host.instanceId,
        dispatch: async (_ctx, candidates, execute) => {
          for (const candidate of candidates) {
            try {
              return await execute(candidate.provider, candidate.modelId ?? '');
            } catch {}
          }
          throw new Error('All candidates failed');
        },
        dispatchStream: async function* (_ctx, candidates, execute) {
          for (const candidate of candidates) {
            try {
              yield* execute(candidate.provider, candidate.modelId ?? '');
              return;
            } catch {}
          }
          throw new Error('All candidates failed');
        },
      }),
    });
  },
} satisfies DeclarativePlugin;
