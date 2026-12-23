import { test, expect } from 'bun:test';
import { listModels, listModelCatalog, declaredLimits } from '../src/model-list';
import { eligibleLanguageMembers } from '../src/language-eligibility';
test('unknown is not a fake model limit; group metadata only narrows provider specifications', () => {
  const model = {
    id: 'm',
    name: 'M',
    limits: { context: 8000, output: 1024 },
    capabilities: { tools: false, streaming: true },
    modalities: { input: ['text', 'image'] as ('text' | 'image')[], output: ['text'] as 'text'[] },
  };
  const provider = { id: 'p', name: 'p', models: [model] };
  const member = {
    provider: 'p',
    model: 'm',
    metadata: {
      limits: { context: 4000 },
      capabilities: { tools: true, streaming: false },
      modalities: { input: ['text'] },
    },
  };
  const groups = new Map([['g', { id: 'g', members: [member, { provider: 'p', model: 'unknown' }] }]]);
  const providers = new Map([['p', provider]]);
  const entries = listModelCatalog(groups, providers);
  expect(entries[2].model?.limits).toBeUndefined();
  expect(entries[1].model).toMatchObject({
    limits: { context: 4000, output: 1024 },
    capabilities: { tools: false, streaming: false },
    modalities: { input: ['text'] },
  });
  expect(listModels(groups, providers).find((m) => m.id === 'g/m')?.capabilities?.tools).toBe(false);
  expect(declaredLimits(model, member)).toEqual({ context: 4000, output: 1024 });
  const candidates = [{ provider, providerId: 'p', modelId: 'm', config: member }];
  expect(() =>
    eligibleLanguageMembers(candidates as any, { model: 'g', messages: [], maxOutputTokens: 1025 }, false),
  ).toThrow();
  expect(() => eligibleLanguageMembers(candidates as any, { model: 'g', messages: [] }, true)).toThrow();
});
