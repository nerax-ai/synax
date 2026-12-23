import { describe, expect, test } from 'bun:test';
import { buildAnalyticsSeries, summarizeAnalytics } from '../src/analytics';
import type { GatewayEvent } from '@synax-ai/sdk';

const coverage = {
  oldestAvailableAt: 0,
  newestAvailableAt: 60_000,
  droppedCount: 0,
  isPartial: false,
};

describe('analytics aggregation', () => {
  test('computes request, rpm, token, success, and latency metrics', () => {
    const events: GatewayEvent[] = [
      {
        type: 'request:end',
        eventId: 'e1',
        timestamp: 0,
        durationMs: 120,
        status: 'success',
        firstTokenMs: 30,
        standardUsage: { totalTokens: { value: 42, source: 'provider_mapped', confidence: 'high' } },
      },
      {
        type: 'request:end',
        eventId: 'e2',
        timestamp: 30_000,
        durationMs: 240,
        status: 'failure',
        standardUsage: { totalTokens: { value: null, source: 'unknown', confidence: 'unknown' } },
      },
      {
        type: 'attempt:end',
        eventId: 'e3',
        timestamp: 31_000,
        durationMs: 80,
        status: 'success',
      },
    ];

    const summary = summarizeAnalytics(events, coverage, { from: 0, to: 60_000 });

    expect(summary.requestCount).toBe(2);
    expect(summary.rpm).toBe(2);
    expect(summary.successRate).toBe(0.5);
    expect(summary.failureRate).toBe(0.5);
    expect(summary.tokenTotal).toBe(42);
    expect(summary.tpm).toBe(42);
    expect(summary.usageQuality.mapped).toBe(42);
    expect(summary.usageQuality.unknown).toBe(2);
    expect(summary.responseLatency.averageMs).toBe(180);
    expect(summary.providerLatency.averageMs).toBe(80);
  });

  test('marks duplicate or incomplete event windows as partial', () => {
    const events: GatewayEvent[] = [
      { type: 'request:end', eventId: 'dupe', timestamp: 0, status: 'success' },
      { type: 'request:end', eventId: 'dupe', timestamp: 1, status: 'success' },
    ];

    const summary = summarizeAnalytics(events, coverage, { from: 0, to: 60_000 });

    expect(summary.coverage.isPartial).toBe(true);
  });

  test('does not double-count request and attempt usage for the same request', () => {
    const events: GatewayEvent[] = [
      {
        type: 'attempt:end',
        eventId: 'a1',
        requestId: 'req-1',
        timestamp: 10,
        status: 'success',
        standardUsage: { totalTokens: { value: 42, source: 'provider_exact', confidence: 'exact' } },
      },
      {
        type: 'request:end',
        eventId: 'r1',
        requestId: 'req-1',
        timestamp: 20,
        status: 'success',
        standardUsage: { totalTokens: { value: 42, source: 'provider_exact', confidence: 'exact' } },
      },
    ];

    const summary = summarizeAnalytics(events, coverage, { from: 0, to: 60_000 });

    expect(summary.tokenTotal).toBe(42);
    expect(summary.usageQuality.exact).toBe(42);
  });

  test('groups request counts and usage by resolved provider', () => {
    const events: GatewayEvent[] = [
      {
        type: 'attempt:end',
        eventId: 'a1',
        requestId: 'req-1',
        timestamp: 10,
        status: 'success',
        resolvedProvider: 'openai',
        standardUsage: { totalTokens: { value: 42, source: 'provider_exact', confidence: 'exact' } },
      },
      {
        type: 'request:end',
        eventId: 'r1',
        requestId: 'req-1',
        timestamp: 20,
        status: 'success',
        resolvedProvider: 'openai',
        standardUsage: { totalTokens: { value: 42, source: 'provider_exact', confidence: 'exact' } },
      },
    ];

    const summary = summarizeAnalytics(events, coverage, { from: 0, to: 60_000, groupBy: 'provider' });

    expect(summary.groups?.openai.requestCount).toBe(1);
    expect(summary.groups?.openai.tokenTotal).toBe(42);
    expect(summary.groups?.openai.successCount).toBe(1);
    expect(summary.groups?.openai.usageQuality.exact).toBe(42);
    expect(summary.groups?.unknown).toBeUndefined();
  });

  test('counts first token latency once per successful request', () => {
    const events: GatewayEvent[] = [
      { type: 'stream:milestone', eventId: 'm1', requestId: 'req-1', timestamp: 10, firstTokenMs: 5 },
      { type: 'attempt:end', eventId: 'a1', requestId: 'req-1', timestamp: 20, status: 'success', firstTokenMs: 5 },
      { type: 'request:end', eventId: 'r1', requestId: 'req-1', timestamp: 30, status: 'success', firstTokenMs: 6 },
      { type: 'attempt:end', eventId: 'a2', requestId: 'req-2', timestamp: 40, status: 'failure', firstTokenMs: 2 },
      { type: 'request:end', eventId: 'r2', requestId: 'req-2', timestamp: 50, status: 'failure', firstTokenMs: 2 },
    ];

    const summary = summarizeAnalytics(events, coverage, { from: 0, to: 60_000 });

    expect(summary.firstTokenLatency.count).toBe(1);
    expect(summary.firstTokenLatency.averageMs).toBe(6);
  });

  test('computes rates from unordered events when no explicit window is supplied', () => {
    const summary = summarizeAnalytics(
      [
        { type: 'request:end', eventId: 'later', timestamp: 60_000, status: 'success' },
        { type: 'request:end', eventId: 'earlier', timestamp: 0, status: 'success' },
      ],
      coverage,
    );

    expect(summary.rpm).toBe(2);
  });

  test('computes current concurrency from unmatched request starts', () => {
    const summary = summarizeAnalytics(
      [
        { type: 'request:start', eventId: 's1', requestId: 'req-1', timestamp: 0 },
        { type: 'request:start', eventId: 's2', requestId: 'req-2', timestamp: 1 },
        { type: 'request:end', eventId: 'e1', requestId: 'req-1', timestamp: 2, status: 'success' },
      ],
      coverage,
      { from: 0, to: 60_000 },
    );

    expect(summary.currentConcurrency).toBe(1);
  });

  test('computes current concurrency at the window end from starts before the window', () => {
    const summary = summarizeAnalytics(
      [
        { type: 'request:start', eventId: 's1', requestId: 'req-before-window', timestamp: -10 },
        { type: 'request:start', eventId: 's2', requestId: 'req-ended', timestamp: 1 },
        { type: 'request:end', eventId: 'e1', requestId: 'req-ended', timestamp: 2, status: 'success' },
      ],
      coverage,
      { from: 0, to: 60_000 },
    );

    expect(summary.currentConcurrency).toBe(1);
  });

  test('rejects non-positive analytics series intervals', () => {
    expect(() =>
      buildAnalyticsSeries([{ type: 'request:end', eventId: 'e1', timestamp: 0, status: 'success' }], coverage, {
        intervalMs: 0,
      }),
    ).toThrow('intervalMs');
  });

  test('uses exclusive window end for exact series intervals', () => {
    const series = buildAnalyticsSeries(
      [
        { type: 'request:end', eventId: 'e1', timestamp: 0, status: 'success' },
        { type: 'request:end', eventId: 'e2', timestamp: 60_000, status: 'success' },
      ],
      coverage,
      { from: 0, to: 120_000, intervalMs: 60_000 },
    );

    expect(series).toHaveLength(2);
    expect(series.map((bucket) => bucket.requestCount)).toEqual([1, 1]);
  });

  test('series carries current concurrency from requests that started before the bucket', () => {
    const series = buildAnalyticsSeries(
      [
        { type: 'request:start', eventId: 's1', requestId: 'req-before-window', timestamp: -10 },
        { type: 'request:end', eventId: 'e1', requestId: 'req-in-window', timestamp: 1, status: 'success' },
      ],
      coverage,
      { from: 0, to: 60_000, intervalMs: 60_000 },
    );

    expect(series).toHaveLength(1);
    expect(series[0].currentConcurrency).toBe(1);
  });

  test('series returns explicit empty-window buckets for carry-over concurrency', () => {
    const series = buildAnalyticsSeries(
      [{ type: 'request:start', eventId: 's1', requestId: 'req-before-window', timestamp: -10 }],
      coverage,
      { from: 0, to: 60_000, intervalMs: 60_000 },
    );

    expect(series).toHaveLength(1);
    expect(series[0].requestCount).toBe(0);
    expect(series[0].currentConcurrency).toBe(1);
  });
});
