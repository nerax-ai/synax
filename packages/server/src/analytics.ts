import type { GatewayEvent, StandardUsage, UsageField } from '@synax-ai/sdk';
import type { TelemetryCoverage } from './telemetry-store';

export interface AnalyticsWindow {
  from?: number;
  to?: number;
  intervalMs?: number;
  groupBy?: 'group' | 'provider' | 'model' | 'dispatcher';
}

export interface QualityBuckets {
  exact: number;
  mapped: number;
  estimated: number;
  unknown: number;
  disputed: number;
  incomplete: number;
}

export interface LatencySummary {
  count: number;
  averageMs: number | null;
  minMs: number | null;
  maxMs: number | null;
}

export interface AnalyticsSummary {
  window: AnalyticsWindow;
  requestCount: number;
  rpm: number;
  currentConcurrency: number;
  tokenTotal: number;
  tpm: number;
  successCount: number;
  failureCount: number;
  successRate: number;
  failureRate: number;
  firstTokenLatency: LatencySummary;
  responseLatency: LatencySummary;
  providerLatency: LatencySummary;
  usageQuality: QualityBuckets;
  groups?: Record<string, Omit<AnalyticsSummary, 'groups'>>;
  coverage: TelemetryCoverage;
}

export interface AnalyticsSeriesBucket extends AnalyticsSummary {
  start: number;
  end: number;
}

export function summarizeAnalytics(
  events: GatewayEvent[],
  coverage: TelemetryCoverage,
  window: AnalyticsWindow = {},
): AnalyticsSummary {
  const scoped = events.filter((event) => inWindow(event, window));
  const requestEnds = scoped.filter((event) => event.type === 'request:end');
  const attemptEnds = scoped.filter((event) => event.type === 'attempt:end');
  const tokenBuckets = emptyBuckets();
  let tokenTotal = 0;

  const requestIdsWithUsage = new Set(
    requestEnds
      .filter((event) => hasUsage(event.standardUsage))
      .map((event) => event.requestId)
      .filter(Boolean),
  );
  const accountingEvents = [
    ...requestEnds,
    ...attemptEnds.filter((event) => !event.requestId || !requestIdsWithUsage.has(event.requestId)),
  ];

  for (const event of accountingEvents) {
    const total = usageTotal(event.standardUsage);
    if (total.value === null) {
      tokenBuckets[qualityForField(total)] += 1;
      continue;
    }
    tokenTotal += total.value;
    tokenBuckets[qualityForField(total)] += total.value;
  }

  const successCount = requestEnds.filter((event) => event.status === 'success').length;
  const failureCount = requestEnds.filter((event) => event.status === 'failure').length;
  const requestCount = requestEnds.length;
  const minutes = getWindowMinutes(scoped, window);

  const summary: AnalyticsSummary = {
    window,
    requestCount,
    rpm: minutes > 0 ? requestCount / minutes : 0,
    currentConcurrency: countCurrentConcurrency(events, window.to),
    tokenTotal,
    tpm: minutes > 0 ? tokenTotal / minutes : 0,
    successCount,
    failureCount,
    successRate: requestCount > 0 ? successCount / requestCount : 0,
    failureRate: requestCount > 0 ? failureCount / requestCount : 0,
    firstTokenLatency: latencySummary(
      requestEnds.filter((event) => event.status === 'success').map((event) => event.firstTokenMs),
    ),
    responseLatency: latencySummary(requestEnds.map((event) => event.durationMs)),
    providerLatency: latencySummary(attemptEnds.map((event) => event.durationMs)),
    usageQuality: tokenBuckets,
    coverage: {
      ...coverage,
      isPartial: coverage.isPartial || hasIncompleteEvents(scoped),
    },
  };

  if (window.groupBy) {
    summary.groups = groupSummaries(scoped, coverage, window);
  }

  return summary;
}

function countCurrentConcurrency(events: GatewayEvent[], at?: number): number {
  const cutoff = at ?? maxTimestamp(events);
  const starts = new Set(
    events
      .filter((event) => event.type === 'request:start' && event.requestId && event.timestamp <= cutoff)
      .map((event) => event.requestId),
  );
  const ended = new Set(
    events
      .filter((event) => event.type === 'request:end' && event.requestId && event.timestamp <= cutoff)
      .map((event) => event.requestId),
  );
  return [...starts].filter((requestId) => requestId && !ended.has(requestId)).length;
}

export function buildAnalyticsSeries(
  events: GatewayEvent[],
  coverage: TelemetryCoverage,
  input: AnalyticsWindow & { intervalMs?: number } = {},
): AnalyticsSeriesBucket[] {
  const scoped = events.filter((event) => inWindow(event, input));
  if (scoped.length === 0 && (input.from === undefined || input.to === undefined)) return [];
  const intervalMs = normalizeInterval(input.intervalMs);
  const from = input.from ?? Math.min(...scoped.map((event) => event.timestamp));
  const to = input.to ?? Math.max(...scoped.map((event) => event.timestamp));
  const bucketCount = Math.max(1, Math.ceil((to - from) / intervalMs));
  if (bucketCount > 1000) throw new RangeError('Analytics series would exceed 1000 buckets');
  const buckets: AnalyticsSeriesBucket[] = [];

  for (let index = 0; index < bucketCount; index++) {
    const start = from + index * intervalMs;
    const end = start + intervalMs;
    const summary = summarizeAnalytics(events, coverage, { ...input, from: start, to: end });
    buckets.push({ ...summary, start, end });
  }

  return buckets;
}

function groupSummaries(
  events: GatewayEvent[],
  coverage: TelemetryCoverage,
  window: AnalyticsWindow,
): Record<string, Omit<AnalyticsSummary, 'groups'>> {
  const groups: Record<string, GatewayEvent[]> = {};
  for (const event of events) {
    const key = groupKey(event, window.groupBy);
    groups[key] ??= [];
    groups[key].push(event);
  }
  return Object.fromEntries(
    Object.entries(groups).map(([key, groupEvents]) => [
      key,
      summarizeAnalytics(groupEvents, coverage, { ...window, groupBy: undefined }),
    ]),
  );
}

function groupKey(event: GatewayEvent, groupBy: AnalyticsWindow['groupBy']): string {
  if (groupBy === 'provider') return event.resolvedProvider ?? 'unknown';
  if (groupBy === 'model') return event.resolvedModel ?? event.requestedModel ?? 'unknown';
  if (groupBy === 'dispatcher') return event.dispatcher ?? 'unknown';
  return event.groupId ?? 'unknown';
}

function usageTotal(usage: StandardUsage | undefined): UsageField {
  return usage?.totalTokens ?? { value: null, source: 'unknown', confidence: 'unknown' };
}

function hasUsage(usage: StandardUsage | undefined): boolean {
  return usage?.totalTokens !== undefined;
}

function qualityForField(field: UsageField): keyof QualityBuckets {
  if (field.source === 'provider_exact') return 'exact';
  if (field.source === 'estimated') return 'estimated';
  if (field.source === 'unknown') return 'unknown';
  if (field.source === 'disputed' || field.disputed) return 'disputed';
  if (field.value === null) return 'unknown';
  return 'mapped';
}

function latencySummary(values: Array<number | undefined>): LatencySummary {
  const present = values.filter((value): value is number => typeof value === 'number');
  if (present.length === 0) return { count: 0, averageMs: null, minMs: null, maxMs: null };
  return {
    count: present.length,
    averageMs: present.reduce((sum, value) => sum + value, 0) / present.length,
    minMs: Math.min(...present),
    maxMs: Math.max(...present),
  };
}

function emptyBuckets(): QualityBuckets {
  return { exact: 0, mapped: 0, estimated: 0, unknown: 0, disputed: 0, incomplete: 0 };
}

function inWindow(event: GatewayEvent, window: AnalyticsWindow): boolean {
  if (window.from !== undefined && event.timestamp < window.from) return false;
  if (window.to !== undefined && event.timestamp >= window.to) return false;
  return true;
}

function getWindowMinutes(events: GatewayEvent[], window: AnalyticsWindow): number {
  const timestamps = events.map((event) => event.timestamp);
  const from = window.from ?? (timestamps.length ? Math.min(...timestamps) : undefined);
  const to = window.to ?? (timestamps.length ? Math.max(...timestamps) : undefined);
  if (from === undefined || to === undefined || to <= from) return 0;
  return (to - from) / 60_000;
}

function maxTimestamp(events: GatewayEvent[]): number {
  return events.length ? Math.max(...events.map((event) => event.timestamp)) : Date.now();
}

function normalizeInterval(intervalMs: number | undefined): number {
  const interval = intervalMs ?? 60_000;
  if (!Number.isFinite(interval) || interval <= 0) {
    throw new RangeError('intervalMs must be a positive number');
  }
  return Math.floor(interval);
}

function hasIncompleteEvents(events: GatewayEvent[]): boolean {
  const seen = new Set<string>();
  const hasDuplicate = events.some((event) => {
    if (!event.eventId) return true;
    if (seen.has(event.eventId)) return true;
    seen.add(event.eventId);
    return false;
  });
  if (hasDuplicate) return true;
  return events.some((event) => event.usageQuality === 'incomplete' || event.terminalState === 'subscription_lost');
}
