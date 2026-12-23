import { test, expect } from 'bun:test';
import { mergeSelection, parseModel } from '../src/models';
import { SynaxWebClient } from '../src/api';
test('no implicit changes, including unchecked rows; sparse updates preserve locally defined fields', () => {
  const local = [
    {
      id: 'one',
      name: 'Local',
      limits: { context: 3000, output: 10 },
      capabilities: { tools: false },
      cost: { input: 1, output: 2 },
    },
    { id: 'two', name: 'Two' },
  ];
  const items = [
    { id: 'one', name: 'one', limits: { output: 12 }, capabilities: { streaming: true } },
    { id: 'three', name: 'Three' },
  ];
  expect(mergeSelection(local, [])).toEqual(local);
  expect(mergeSelection(local, items.slice(1))).toEqual([...local, items[1]]);
  expect(mergeSelection(local, items.slice(0, 1))).toEqual([
    { ...local[0], limits: { context: 3000, output: 12 }, capabilities: { tools: false, streaming: true } },
    local[1],
  ]);
  expect(local[0].limits?.output).toBe(10);
});
test('manual configuration retains unknown values, explicit false and zero pricing', () => {
  const data = new FormData();
  data.set('id', 'team/m');
  expect(parseModel(data)).toEqual({ id: 'team/m', name: 'team/m' });
  data.set('tools', 'false');
  data.set('input', '0');
  data.set('outputPrice', '2');
  data.set('context', '10');
  expect(parseModel(data)).toMatchObject({
    capabilities: { tools: false },
    cost: { input: 0, output: 2 },
    limits: { context: 10 },
  });
  data.append('outMode', 'text');
  expect(parseModel(data).modalities).toEqual({ output: ['text'] });
  data.set('output', '11');
  expect(() => parseModel(data)).toThrow();
});
test('client never discovers while reading or writing; all calls use management authorization', async () => {
  const calls: string[] = [];
  const client = new SynaxWebClient({
    authToken: 'fixture',
    fetchImpl: (async (url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture');
      calls.push((init.method ?? 'GET') + ' ' + url);
      return Response.json({ success: true, data: { models: [], revision: 'r' } });
    }) as typeof fetch,
  });
  const snap = await client.readProviderModels('p/q');
  await client.saveProviderModels('p/q', snap);
  expect(calls).toEqual(['GET /api/providers/p%2Fq/models', 'PUT /api/providers/p%2Fq/models']);
  await client.discoverProviderModels('p/q');
  expect(calls[2]).toBe('POST /api/providers/p%2Fq/discover-models');
});
