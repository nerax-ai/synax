import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Synax } from '@synax-ai/core';
import type { GatewayEvent, LanguageModelCost, UsageField } from '@synax-ai/sdk';
import {
  diagnosticQuery,
  diagnosticsSchema,
  requestGroups,
  visibleGroups,
  uniqueAttempts,
  type ObservationScope,
} from './diagnostics';

export type PriceList = Record<string, Record<string, LanguageModelCost>>;
const amount = z.number().nonnegative();
const rate = z.object({ input: amount, output: amount, cacheRead: amount.optional(), cacheWrite: amount.optional() });
const basis = z.enum(['configured', 'catalog', 'unknown']);
type Price = { basis: z.infer<typeof basis>; rate?: LanguageModelCost; ambiguousCache?: boolean };
// The event store controls lifetime. Do not add pricing to raw telemetry or look it up at query time.
const prices = new WeakMap<GatewayEvent, Price>();
export function priceAtStart(event: GatewayEvent, runtime: Synax, config?: PriceList) {
  const { resolvedProvider: provider, resolvedModel: model } = event;
  if (event.type !== 'attempt:start' || !model || !provider || (event.capability && event.capability !== 'language'))
    return;
  const configured = config?.[provider]?.[model];
  const instance = runtime.getProvider(provider);
  const entry = configured === undefined ? instance?.models?.find((m) => m.id === model) : undefined;
  const raw = configured ?? (entry && 'cost' in entry ? entry.cost : undefined);
  // The current Messages adapter forwards input_tokens without marking whether it includes cache.
  const ambiguousCache = instance?.protocols?.protocols?.some((p) => p.id === 'anthropic.messages');
  if (ambiguousCache) prices.set(event, { basis: 'unknown', ambiguousCache });
  if (raw === undefined) return;
  const parsed = rate.safeParse(raw);
  if (parsed.success)
    prices.set(event, {
      basis: configured === undefined ? 'catalog' : 'configured',
      rate: parsed.data,
      ambiguousCache,
    });
}

const by = z.enum(['request', 'group', 'model', 'provider', 'hour']);
export const costQuery = diagnosticQuery
  .pick({ group: true, requestId: true })
  .extend({
    traffic: z.enum(['all', 'business', 'validation']).optional(),
    by: by.optional(),
    from: z.coerce.number().int().nonnegative().optional(),
    to: z.coerce.number().int().nonnegative().optional(),
  })
  .refine((q) => q.from === undefined || q.to === undefined || q.from < q.to);
export type CostQuery = z.infer<typeof costQuery>;
const units = z.object({
  input: amount.nullable(),
  regular: amount.nullable(),
  cacheRead: amount.nullable(),
  cacheWrite: amount.nullable(),
  output: amount.nullable(),
  reasoning: amount.nullable(),
  estimatedUsd: amount.nullable(),
  reportedUsd: amount.nullable(),
});
const line = units.extend({
  provider: z.string().optional(),
  model: z.string().optional(),
  basis,
  rate: rate.optional(),
  quality: z.enum(['complete', 'missing_price', 'missing_usage', 'conflict', 'unattributed', 'estimated_usage']),
  status: z.string(),
});
const row = units.extend({
  key: z.string(),
  calls: z.number(),
  requests: z.number(),
  partial: z.boolean(),
  lines: z.array(line).optional(),
});
export const costsSchema = z.object({ by, coverage: diagnosticsSchema.shape.coverage, rows: z.array(row) });
export type CostReport = z.infer<typeof costsSchema>;
type Line = z.infer<typeof line>;

function quote(event: GatewayEvent, price: Price, attributed: boolean): Line {
  const u = event.standardUsage;
  let conflict = event.usageQuality === 'disputed',
    estimated = false;
  function count(field?: UsageField) {
    if (field?.source === 'disputed' || field?.disputed) conflict = true;
    if (field?.value == null || field.source === 'unknown') return null;
    if (!Number.isSafeInteger(field.value) || field.value < 0) {
      conflict = true;
      return null;
    }
    if (field.source === 'estimated') estimated = true;
    return field.value;
  }
  const input = count(u?.inputTokens?.total),
    output = count(u?.outputTokens?.total);
  let regular = count(u?.inputTokens?.noCache),
    cacheRead = count(u?.inputTokens?.cacheRead),
    cacheWrite = count(u?.inputTokens?.cacheWrite);
  const reasoning = count(u?.outputTokens?.reasoning),
    total = count(u?.totalTokens);
  let estimatedUsd: number | null = null;
  const { rate: r, ambiguousCache } = price;
  const ambiguous = ambiguousCache && regular === null && (cacheRead !== 0 || cacheWrite !== 0);
  let quality: Line['quality'] = 'missing_usage';
  if (output !== null && reasoning !== null && reasoning > output) conflict = true;
  if (input !== null && output !== null && !ambiguous) {
    const sum = (regular ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    if (sum > input || (total !== null && total !== input + output)) conflict = true;
    if (sum === input) {
      regular ??= 0;
      cacheRead ??= 0;
      cacheWrite ??= 0;
    }
    if (regular === null && cacheRead !== null && cacheWrite !== null) regular = input - cacheRead - cacheWrite;
    // A single explicit rate for all input categories needs no guessed split.
    if (r && r.input === r.cacheWrite && r.input === r.cacheRead && event.usageQuality !== 'incomplete') {
      const flat = (input * r.input + output * r.output) / 1_000_000;
      if (Number.isFinite(flat)) {
        estimatedUsd = flat;
        quality = estimated ? 'estimated_usage' : 'complete';
      }
    }
    if (regular !== null && cacheRead !== null && cacheWrite !== null) {
      if (regular + cacheRead + cacheWrite !== input) conflict = true;
      if (event.usageQuality !== 'incomplete') quality = 'missing_price';
      if (
        r &&
        (!cacheRead || r.cacheRead !== undefined) &&
        (!cacheWrite || r.cacheWrite !== undefined) &&
        event.usageQuality !== 'incomplete'
      ) {
        const value =
          (regular * r.input + cacheRead * (r.cacheRead ?? 0) + cacheWrite * (r.cacheWrite ?? 0) + output * r.output) /
          1_000_000;
        if (Number.isFinite(value)) {
          estimatedUsd = value;
          quality = estimated ? 'estimated_usage' : 'complete';
        }
      }
    }
  }
  if (!attributed) quality = 'unattributed';
  if (conflict) {
    quality = 'conflict';
    estimatedUsd = null;
  }
  return {
    rate: r,
    basis: price.basis,
    quality,
    provider: attributed ? event.resolvedProvider : undefined,
    model: attributed ? event.resolvedModel : undefined,
    input: ambiguous ? null : input,
    regular: regular !== null && regular >= 0 ? regular : null,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    estimatedUsd,
    reportedUsd:
      typeof u?.reportedUsd === 'number' && Number.isFinite(u.reportedUsd) && u.reportedUsd >= 0 ? u.reportedUsd : null,
    status: event.terminalState ?? event.status ?? 'unknown',
  };
}
const fields = Object.keys(units.shape) as Array<keyof z.infer<typeof units>>;
export function costs(scope: ObservationScope, input: CostQuery = {}): CostReport {
  const q = costQuery.parse(input),
    by = q.by ?? 'group';
  const groups = new Map(
    [...visibleGroups(scope)].filter(([id]) => !q.group || id === q.group).map(([id, g]) => [id.toLowerCase(), g]),
  );
  const buckets = new Map<string, z.infer<typeof row>>();
  for (const { id, items, group, end, last } of requestGroups(scope, groups)) {
    if (q.traffic && q.traffic !== 'all' && items.some((e) => e.validation) !== (q.traffic === 'validation')) continue;
    const start = items.find((e) => e.type === 'request:start'),
      at = start?.timestamp ?? last.timestamp;
    if (
      (q.requestId && id !== q.requestId) ||
      (q.from !== undefined && at < q.from) ||
      (q.to !== undefined && at >= q.to)
    )
      continue;
    const starts = new Map(items.filter((e) => e.type === 'attempt:start').map((e) => [e.attemptId, e]));
    const attempts = uniqueAttempts(items);
    const evidence = new Map(attempts.map((e) => [e.attemptId, e]));
    const conflicts = new Set<string>();
    for (const e of items) {
      if (e.type !== 'attempt:end' || !e.attemptId) continue;
      const first = evidence.get(e.attemptId);
      if (
        first &&
        first !== e &&
        (e.resolvedProvider !== first.resolvedProvider ||
          e.resolvedModel !== first.resolvedModel ||
          !isDeepStrictEqual(e.standardUsage, first.standardUsage))
      )
        conflicts.add(e.attemptId);
    }
    const calls = attempts.filter((e) => e.invokedAt !== undefined && e.attemptId);
    const unassigned = !calls.length;
    if (unassigned && (end?.trace?.observed || end?.trace?.skipped.length || end?.resultSource) && !end?.standardUsage)
      continue;
    const counted = new Set<string>();
    const incomplete =
      !start ||
      !end ||
      unassigned ||
      starts.size !== attempts.length ||
      items.filter((e) => e.type === 'request:start').length > 1;
    // A request total is not another call. Use it only when no attempt has usable evidence.
    const summaryOnly =
      !conflicts.size && !!end?.standardUsage && calls.length > 0 && calls.every((e) => !e.standardUsage);
    for (const event of unassigned ? [end ?? last] : summaryOnly ? [end!] : calls) {
      const opening = starts.get(event.attemptId);
      const price =
        opening && opening.resolvedModel === event.resolvedModel && opening.resolvedProvider === event.resolvedProvider
          ? prices.get(opening)
          : undefined;
      const record =
        event.attemptId && conflicts.has(event.attemptId)
          ? { ...event, standardUsage: undefined, usageQuality: 'disputed' as const }
          : event;
      const item = quote(record, price ?? { basis: 'unknown' }, !unassigned && !summaryOnly);
      const key =
        {
          request: id,
          group: group.id,
          provider: item.provider,
          model: item.model,
          hour: new Date(at).toISOString().slice(0, 13) + ':00:00.000Z',
        }[by] ?? 'unattributed';
      let bucket = buckets.get(key);
      const hasPrevious = !!bucket;
      if (!bucket) {
        bucket = {
          key,
          requests: 0,
          calls: 0,
          partial: false,
          input: null,
          output: null,
          cacheRead: null,
          cacheWrite: null,
          regular: null,
          reasoning: null,
          estimatedUsd: null,
          reportedUsd: null,
          lines: q.requestId ? [] : undefined,
        };
        buckets.set(key, bucket);
      }
      if (!counted.has(key)) bucket.requests++;
      counted.add(key);
      if (!unassigned) bucket.calls += summaryOnly ? calls.length : 1;
      bucket.partial ||= incomplete || item.quality !== 'complete';
      bucket.lines?.push(item);
      for (const f of fields) {
        const value = item[f];
        if (hasPrevious && (f === 'reasoning' || f === 'reportedUsd') && (value === null) !== (bucket[f] === null))
          bucket.partial = true;
        if (value !== null) {
          const sum = (bucket[f] ?? 0) + value;
          if (Number.isFinite(sum)) bucket[f] = sum;
          else bucket.partial = true;
        }
      }
    }
  }
  return { by, coverage: scope.store.coverage(), rows: [...buckets.values()] };
}
