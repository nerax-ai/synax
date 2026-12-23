import { expect, test } from 'bun:test';
import { providerConfig, groupConfig, endpointConfig, nextStep } from '../src/forms';
const provider = ['main', 'chat', 'https://api.example.com/v1', 'SYNAX_MAIN_KEY'] as const;
test('guided provider uses a canonical contribution and only an environment reference', () => {
  expect(providerConfig(...provider, [])).toEqual({
    id: 'main',
    use: '@synax-ai/provider-openai-chat/openai-chat',
    options: { baseURL: provider[2], apiKey: { backend: 'env', name: 'SYNAX_MAIN_KEY', revision: 'v1' } },
  });
  expect(() => providerConfig(...provider, ['main'])).toThrow();
  for (const url of ['https://alice:pw@host', 'https://host/v1?token=key', 'file:///home', 'not-a-url'])
    expect(() => providerConfig('a', 'chat', url, 'MAIN_KEY', [])).toThrow();
  expect(() => providerConfig('a', 'chat', provider[2], 'sk-demo-secret', [])).toThrow();
});
test('group keeps order, checks providers and rejects empty or duplicate members', () => {
  const a = { provider: 'main', model: 'm1' },
    b = { provider: 'main', model: 'm2' };
  expect(groupConfig('dev', [a, b], ['main'], []).members).toEqual([a, b]);
  for (const members of [[], [a, a], [{ ...a, provider: 'gone' }], [{ ...a, model: ' ' }]])
    expect(() => groupConfig('dev', members, ['main'], [])).toThrow();
});
test('base path is normalized and refuses collisions with management or existing routes', () => {
  expect(endpointConfig('openai', '/v1/', [])).toEqual({ use: '@synax-ai/endpoint-openai/openai', basePath: '/v1' });
  for (const p of ['/api', '/api/v1', '/health', '/', '/a/../b', 'v1', '/test?x', '/v1'])
    expect(() => endpointConfig('anthropic', p, [{ use: 'other', basePath: '/v1' }])).toThrow();
});
test('guide chooses the first missing resource', () => {
  expect([nextStep(0, 0, 0), nextStep(2, 0, 1), nextStep(1, 2, 0), nextStep(1, 1, 1)]).toEqual([
    'providers',
    'groups',
    'endpoints',
    'diagnostics',
  ]);
});

test('official presets use real plugin paths; IDs and paths cannot silently collide', () => {
  expect(providerConfig('ai', 'responses', provider[2], 'OPENAI_KEY', []).use).toBe(
    '@synax-ai/provider-openai-responses/openai-responses',
  );
  expect(providerConfig('claude', 'anthropic', 'https://api.anthropic.com', 'ANTHROPIC_KEY', []).use).toBe(
    '@synax-ai/provider-anthropic/anthropic',
  );
  expect(() => providerConfig('../bad', 'chat', provider[2], provider[3], [])).toThrow();
  expect(() => groupConfig('coding', [{ provider: 'a', model: 'b' }], ['a'], ['coding'])).toThrow();
  expect(() => endpointConfig('openai', '/new', [endpointConfig('openai', '/v1', [])])).toThrow();
});
test('resource display escapes model data and never prints raw credentials', async () => {
  const { resourceList } = await import('../src/management');
  const inventory = {
    providers: [
      {
        id: '<b>unsafe</b>',
        use: 'custom',
        options: { apiKey: 'SECRET', baseURL: 'https://u:SECRET@host/v1?key=SECRET' },
      },
    ],
    groups: [],
    endpoints: [],
  };
  expect(resourceList('providers', inventory)).not.toContain('SECRET');
  expect(resourceList('providers', inventory)).toContain('&lt;b&gt;unsafe&lt;/b&gt;');
  expect(resourceList('groups', { ...inventory, providers: [] })).toContain('Add a provider first');
});
