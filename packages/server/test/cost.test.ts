import { expect, test } from 'bun:test';
import { Synax, standardUsageFromLanguageUsage } from '@synax-ai/core';
import { noopLogger } from '@nerax-ai/logger';
import type { GatewayEvent } from '@synax-ai/sdk';
import { InMemoryTelemetryStore } from '../src/telemetry-store';
import { costs, priceAtStart } from '../src/costs';

const rates = { input: 2, cacheRead: 0.5, cacheWrite: 3, output: 8 };
const sample = {
  inputTokens: { total: 1000, noCache: undefined, cacheRead: 200, cacheWrite: 100 },
  outputTokens: { total: 300, reasoning: 50 },
  reportedUsd: 0.005,
};
const usage = standardUsageFromLanguageUsage(sample);
function fixture() {
  const store = new InMemoryTelemetryStore();
  const runtime = new Synax({
    providers: [],
    logger: noopLogger,
    groups: [
      {
        id: 'chat',
        members: [
          { provider: 'a', model: 'small' },
          { provider: 'b', model: 'big' },
        ],
      },
    ],
  });
  const write = (event: Partial<GatewayEvent>, price?: typeof rates) => {
    const stored = store.append({
      type: 'request:start',
      requestId: 'one',
      requestedModel: 'chat',
      groupId: 'chat',
      timestamp: 100,
      ...event,
    });
    priceAtStart(
      stored,
      runtime,
      price ? { [stored.resolvedProvider!]: { [stored.resolvedModel!]: price } } : undefined,
    );
  };
  return { scope: { runtime, store }, write };
}
const a = { resolvedProvider: 'a', resolvedModel: 'small', attemptId: 'a' };
const b = { resolvedProvider: 'b', resolvedModel: 'big', attemptId: 'b' };
const end = { type: 'request:end' as const, standardUsage: usage, trace: { observed: true, skipped: [] } };
test('price snapshot, failed attempt, deduplication, dimensions and exact bounds', () => {
  const { scope, write } = fixture();
  const price = { ...rates };
  write({});
  write({ ...a, type: 'attempt:start' }, price);
  price.input = 30;
  const fail = { ...a, type: 'attempt:end' as const, invokedAt: 101, status: 'failure' as const, standardUsage: usage };
  write(fail);
  write(fail);
  write({ ...b, type: 'attempt:start' }, rates);
  write({ ...b, type: 'attempt:end', invokedAt: 102, standardUsage: usage });
  write({ ...end, resolvedProvider: 'b', resolvedModel: 'big' });
  const { rows } = costs(scope, { requestId: 'one', by: 'request', from: 100, to: 101 });
  expect(rows[0]).toMatchObject({
    requests: 1,
    calls: 2,
    estimatedUsd: 0.0084,
    reportedUsd: 0.01,
    input: 2000,
    output: 600,
    reasoning: 100,
    partial: false,
  });
  expect(rows[0].lines?.[0]).toMatchObject({
    estimatedUsd: 0.0042,
    basis: 'configured',
    regular: 700,
    cacheRead: 200,
    cacheWrite: 100,
  });
  expect(
    costs(scope, { by: 'model' })
      .rows.map((r) => r.key)
      .sort(),
  ).toEqual(['big', 'small']);
  expect(
    costs(scope, { by: 'provider' })
      .rows.map((r) => r.key)
      .sort(),
  ).toEqual(['a', 'b']);
  expect(costs(scope, { by: 'hour' }).rows[0].key).toBe('1970-01-01T00:00:00.000Z');
  expect(costs(scope, { to: 100 }).rows).toEqual([]);
});
test('unknown price and incomplete usage never become zero; request-only usage is unattributed', () => {
  const { scope, write } = fixture();
  write({});
  write({ ...a, type: 'attempt:start' });
  write({ ...a, type: 'attempt:end', invokedAt: 100, standardUsage: usage });
  write(end);
  expect(costs(scope).rows[0]).toMatchObject({ estimatedUsd: null, reportedUsd: 0.005, partial: true });
  scope.store.purge();
  write({});
  write(end);
  expect(costs(scope, { by: 'provider' }).rows[0]).toMatchObject({
    key: 'unattributed',
    estimatedUsd: null,
    input: 1000,
    partial: true,
  });
  for (const [input, price, expected] of [
    [{ total: 1 }, rates, null],
    [{ cacheRead: 2000 }, rates, null],
    [{}, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 0],
    [{ cacheWrite: undefined }, rates, null],
  ] as const) {
    scope.store.purge();
    write({});
    write({ ...a, type: 'attempt:start' }, price);
    write({
      ...a,
      type: 'attempt:end',
      invokedAt: 100,
      standardUsage: standardUsageFromLanguageUsage({ ...sample, inputTokens: { ...sample.inputTokens, ...input } }),
    });
    write(end);
    expect(costs(scope).rows[0].estimatedUsd).toBe(expected);
  }
});

test('catalog fallback, missing attempt data and disputed fields never inflate the price', async () => {
  const { scope, write } = fixture();
  await scope.runtime.addProvider({
    id: 'a',
    name: 'a',
    models: [{ id: 'small', name: 'small', cost: rates }],
    language: {
      async generate() {
        throw Error();
      },
      async *stream() {},
      async models() {
        return [];
      },
    },
  });
  write({});
  write({ ...a, type: 'attempt:start' });
  write({ ...a, type: 'attempt:end', invokedAt: 101, standardUsage: usage });
  write(end);
  expect(costs(scope, { requestId: 'one' }).rows[0].lines?.[0]).toMatchObject({
    basis: 'catalog',
    estimatedUsd: 0.0042,
  });
  scope.store.purge();
  write({});
  write({ ...a, type: 'attempt:start' });
  write({ ...a, type: 'attempt:end', invokedAt: 101 });
  write(end);
  expect(costs(scope).rows[0]).toMatchObject({ calls: 1, input: 1000, partial: true, estimatedUsd: null });
  scope.store.purge();
  write({});
  write({ ...a, type: 'attempt:start' });
  write({ ...a, type: 'attempt:end', invokedAt: 101, usageQuality: 'disputed', standardUsage: usage });
  write(end);
  expect(costs(scope, { requestId: 'one' }).rows[0].lines?.[0]).toMatchObject({
    quality: 'conflict',
    estimatedUsd: null,
  });
  await scope.runtime.close();
});

test('contradictory duplicates do not select a convenient first amount', () => {
  const { scope, write } = fixture();
  write({});
  write({ ...a, type: 'attempt:start' }, rates);
  write({ ...a, type: 'attempt:end', invokedAt: 101, standardUsage: usage });
  write({ ...a, type: 'attempt:end', invokedAt: 101, standardUsage: { ...usage, reportedUsd: 1 } });
  write(end);
  expect(costs(scope).rows[0]).toMatchObject({ calls: 1, reportedUsd: null, estimatedUsd: null, partial: true });
});

test('missing cache splits require explicit flat pricing; ambiguous Messages totals cannot be repriced', async () => {
  const { scope, write } = fixture();
  const totalsOnly = standardUsageFromLanguageUsage({
    ...sample,
    inputTokens: { ...sample.inputTokens, cacheRead: undefined, cacheWrite: undefined },
  });
  const flat = { input: 2, output: 8, cacheRead: 2, cacheWrite: 2 };
  write({});
  write({ ...a, type: 'attempt:start' }, flat);
  write({ ...a, type: 'attempt:end', invokedAt: 101, standardUsage: totalsOnly });
  write(end);
  expect(costs(scope).rows[0]).toMatchObject({ cacheRead: null, regular: null, estimatedUsd: 0.0044 });
  scope.store.purge();
  await scope.runtime.addProvider({
    id: 'a',
    name: 'a',
    protocols: { protocols: [{ id: 'anthropic.messages', capability: 'language' }] },
    language: {
      async generate() {
        throw Error();
      },
      async *stream() {},
      async models() {
        return [];
      },
    },
  });
  write({});
  write({ ...a, type: 'attempt:start' }, rates);
  write({ ...a, type: 'attempt:end', invokedAt: 101, standardUsage: usage });
  write(end);
  expect(costs(scope).rows[0]).toMatchObject({ input: null, estimatedUsd: null, partial: true });
  await scope.runtime.close();
});
