import { authorizeGatewayRequest, DefaultDispatcher, type Synax } from '@synax-ai/core';
import type { CallerIdentity, GatewayAuthorizationConfig, GatewayEvent, GroupMember, GroupConfig } from '@synax-ai/sdk';
import { z } from 'zod';
import type { InMemoryTelemetryStore } from './telemetry-store';

const identifier = z.string().min(1).max(512);
export const diagnosticQuery = z.strictObject({
  requestId: identifier.optional(),
  output: z.literal('tools').optional(),
  group: identifier.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: z.coerce.number().int().nonnegative().optional(),
});
export type DiagnosticQuery = z.infer<typeof diagnosticQuery>;
const tokens = z.number().nonnegative().optional();
const toolName = z.string().regex(/^[\p{L}\p{N}_.:-]{1,64}$/u);
const toolSummary = z.object({
  count: z.number().int().positive(),
  names: z.array(toolName).max(16),
});
const outcome = {
  finishReason: z.string().optional(),
  providerDurationMs: z.number().optional(),
  usage: z
    .object({
      input: tokens,
      output: tokens,
      total: tokens,
      cacheRead: tokens,
      cacheWrite: tokens,
      reasoning: tokens,
    })
    .optional(),
};
const step = z.object({
  ...outcome,
  provider: z.string(),
  model: z.string(),
  at: z.number(),
  kind: z.enum(['skipped', 'called', 'not_called', 'unknown']),
  reason: z.string(),
  firstTokenMs: z.number().optional(),
  durationMs: z.number().optional(),
});
const summary = z.object({
  ...outcome,
  protocol: z.string().optional(),
  dispatcher: z.string().optional(),
  executionMode: z.string().optional(),
  stream: z.boolean().optional(),
  toolCalls: toolSummary.optional(),
  validation: z.boolean(),
  id: z.string(),
  group: z.string(),
  requested: z.string(),
  model: z.string().optional(),
  provider: z.string().optional(),
  at: z.number(),
  status: z.string(),
  durationMs: z.number().optional(),
  firstTokenMs: z.number().optional(),
  attempts: z.number().nullable(),
  fallbacks: z.number().nullable(),
  incomplete: z.boolean(),
  steps: z.array(step).optional(),
});
export const diagnosticsSchema = z.object({
  observedAt: z.number(),
  groups: z.array(z.string()),
  next: z.number().optional(),
  coverage: z.object({
    oldestAvailableAt: z.number().nullable(),
    newestAvailableAt: z.number().nullable(),
    droppedCount: z.number(),
    isPartial: z.boolean(),
  }),
  requests: z.array(summary),
  members: z.array(
    z.object({
      group: z.string(),
      provider: z.string(),
      model: z.string(),
      revision: z.string(),
      state: z.string(),
      failures: z.number(),
      until: z.number().optional(),
      lastSuccessAt: z.number().optional(),
      lastFailureAt: z.number().optional(),
      lastFailure: z.string().optional(),
    }),
  ),
});
export type Diagnostics = z.infer<typeof diagnosticsSchema>;

export interface ObservationScope {
  runtime: Synax;
  store: InMemoryTelemetryStore;
  authorization?: GatewayAuthorizationConfig;
  caller?: CallerIdentity;
}

export function visibleGroups({ runtime, authorization, caller }: ObservationScope) {
  const result = new Map<string, GroupConfig>();
  for (const group of runtime.listGroups()) {
    if (!authorization) {
      result.set(group.id, group);
      continue;
    }
    const candidates: GroupMember[] = group.members.map((config) => ({
      config,
      providerId: config.provider,
      provider: runtime.getProvider(config.provider) ?? { id: config.provider, name: config.provider },
      modelId: config.model ?? config.default,
      id: config.id,
      alias: config.alias,
    }));
    try {
      const allowed =
        authorizeGatewayRequest(
          authorization,
          {
            groupId: group.id,
            requestId: 'inspect',
            caller,
            capability: 'language',
            state: {},
            requestedModel: group.id,
            request: undefined,
          },
          candidates,
        )?.candidates ?? candidates;
      result.set(group.id, { ...group, members: allowed.map((m) => m.config!) });
    } catch {
      /* Default deny; even an absent runtime must not expose restricted members. */
    }
  }
  return result;
}

export function matchesMember(group: GroupConfig, provider?: string, model?: string) {
  return group.members.some((m) => m.provider === provider && (m.model ?? m.default) === model);
}

export function requestGroups(scope: ObservationScope, groups: Map<string, GroupConfig>) {
  const { store } = scope;
  const events = store.query({ since: 0, limit: store.getMaxEvents() }).events;
  const requests = new Map<string, GatewayEvent[]>();
  for (const e of events) {
    if (
      !e.requestId ||
      (e.capability && e.capability !== 'language') ||
      !['request:start', 'request:end', 'attempt:end', 'attempt:start', 'stream:milestone'].includes(e.type)
    )
      continue;
    const items = requests.get(e.requestId);
    if (items) items.push(e);
    else requests.set(e.requestId, [e]);
  }
  const rows = [];
  for (const [id, items] of requests) {
    const last = items.at(-1)!;
    const end = items.filter((e) => e.type === 'request:end').at(-1);
    const requested = end?.requestedModel ?? items[0].requestedModel ?? '';
    const key = (end?.groupId ?? last.groupId ?? requested.split('/')[0]).toLowerCase();
    const group = groups.get(key);
    if (
      !group ||
      (requested && requested.split('/')[0].toLowerCase() !== key) ||
      items.some(
        (e) => (e.groupId && e.groupId.toLowerCase() !== key) || (e.requestedModel && e.requestedModel !== requested),
      )
    )
      continue;
    if (new Set(items.filter((e) => e.caller).map((e) => JSON.stringify([e.caller?.source, e.caller?.id]))).size > 1)
      continue;
    if (new Set(items.map((e) => !!e.validation)).size > 1) continue;
    if (
      requested.includes('/') &&
      !group.members.some((m) =>
        [m.id, m.model, m.alias, m.default].includes(requested.slice(requested.indexOf('/') + 1)),
      )
    )
      continue;
    // Never transfer a result to a different member after revocation or configuration changes.
    if (items.some((e) => e.resolvedProvider && !matchesMember(group, e.resolvedProvider, e.resolvedModel))) continue;
    if (end?.trace?.skipped.some((s) => !matchesMember(group, s.provider, s.model))) continue;
    rows.push({ id, items, group, end, requested, last });
  }
  return rows;
}

export function uniqueAttempts(items: GatewayEvent[]) {
  const seen = new Set<string>();
  return items.filter((e) => {
    if (e.type !== 'attempt:end') return false;
    if (!e.attemptId) return true;
    if (seen.has(e.attemptId)) return false;
    seen.add(e.attemptId);
    return true;
  });
}

function toolCalls(event?: GatewayEvent) {
  const calls = event?.trace?.toolCalls;
  if (!calls || !Number.isSafeInteger(calls.count) || calls.count < 1) return;
  // A recorder may have redacted individual names. Preserve the count, never forward extra fields.
  const names = Array.isArray(calls.names) ? calls.names.slice(0, Math.min(16, calls.count)) : [];
  return { count: calls.count, names: names.filter((name) => toolName.safeParse(name).success) };
}

function metrics(event?: GatewayEvent) {
  const usage = event?.standardUsage;
  const value = (n?: number | null) => (n != null && Number.isFinite(n) && n >= 0 ? n : undefined);
  const reason = event?.finishReason;
  return {
    finishReason:
      reason &&
      ['stop', 'length', 'tool-calls', 'content-filter', 'sensitive-content', 'error', 'other'].includes(reason)
        ? reason
        : undefined,
    providerDurationMs: value(event?.providerDurationMs),
    usage: usage && {
      input: value(usage.inputTokens?.total?.value),
      output: value(usage.outputTokens?.total?.value),
      total: value(usage.totalTokens?.value),
      cacheRead: value(usage.inputTokens?.cacheRead?.value),
      cacheWrite: value(usage.inputTokens?.cacheWrite?.value),
      reasoning: value(usage.outputTokens?.reasoning?.value),
    },
  };
}

function describe(
  { id, items, group, end, requested, last }: ReturnType<typeof requestGroups>[number],
  detail: boolean,
): z.infer<typeof summary> {
  const start = items.find((e) => e.type === 'request:start');
  const attempts = uniqueAttempts(items);
  const finished = new Set(attempts.map((a) => a.attemptId));
  const calls = attempts.filter((e) => e.invokedAt !== undefined);
  const trace = end?.trace;
  const known =
    trace?.observed || end?.resultSource !== undefined || (!!trace?.skipped.length && attempts.length === 0);
  const incomplete =
    !start ||
    !end ||
    !known ||
    !!trace?.truncated ||
    items.filter((e) => e.type === 'request:start').length !== 1 ||
    items.filter((e) => e.type === 'request:end').length !== 1 ||
    items.some((e) => e.type === 'attempt:start' && !finished.has(e.attemptId));
  const first = items.find((e) => e.type === 'stream:milestone' && e.firstTokenMs !== undefined);
  const steps: z.infer<typeof step>[] | undefined = detail ? [] : undefined;
  if (steps) {
    for (const s of trace?.skipped ?? [])
      steps.push({ provider: s.provider, model: s.model ?? '', at: s.timestamp, reason: s.reason, kind: 'skipped' });
    for (const e of attempts)
      steps.push({
        ...metrics(e),
        provider: e.resolvedProvider ?? '',
        model: e.resolvedModel ?? '',
        at: e.durationMs !== undefined ? e.timestamp - e.durationMs : (e.invokedAt ?? e.timestamp),
        kind: e.invokedAt !== undefined ? 'called' : known ? 'not_called' : 'unknown',
        reason: e.failureKind ?? e.terminalState ?? e.status ?? 'unknown',
        durationMs: e.durationMs,
        firstTokenMs: e.firstTokenMs,
      });
    steps.sort((a, b) => a.at - b.at);
  }
  return {
    ...metrics(end),
    stream: trace?.stream,
    protocol: start?.endpointProtocol,
    dispatcher: end?.dispatcher,
    executionMode: end?.executionMode,
    toolCalls: toolCalls(end),
    id,
    group: group.id,
    validation: items.some((e) => e.validation),
    requested,
    model: end?.resolvedModel,
    provider: end?.resolvedProvider,
    at: start?.timestamp ?? last.timestamp,
    status: trace?.interruptedAfterOutput ? 'interrupted' : (end?.terminalState ?? end?.status ?? 'unknown'),
    durationMs: end?.durationMs,
    firstTokenMs: first && start ? Math.max(0, first.timestamp - start.timestamp) : undefined,
    attempts: incomplete ? null : calls.length,
    fallbacks: incomplete ? null : Math.max(0, calls.length - 1),
    incomplete,
    steps,
  };
}

export function inspect(scope: ObservationScope, input: DiagnosticQuery = {}): Diagnostics {
  const query = diagnosticQuery.parse(input);
  const visible = visibleGroups(scope);
  const groups = new Map(
    [...visible].filter(([id]) => !query.group || id === query.group).map(([id, g]) => [id.toLowerCase(), g]),
  );
  const limit = query.limit ?? 30;
  const rows = requestGroups(scope, groups)
    .filter(
      (r) =>
        (!query.requestId || r.id === query.requestId) &&
        (!query.output || (r.end?.trace?.toolCalls?.count ?? 0) > 0 || r.end?.finishReason === 'tool-calls') &&
        (query.before === undefined || (r.last.sequence ?? 0) < query.before),
    )
    .sort((a, b) => (b.last.sequence ?? 0) - (a.last.sequence ?? 0));
  const members: Diagnostics['members'] = [];
  for (const group of groups.values()) {
    const dispatcher = scope.runtime.getDispatcher(group.use ?? 'default');
    for (const m of group.members) {
      const provider = scope.runtime.getProvider(m.provider),
        model = m.model ?? m.default;
      const view =
        provider && model && dispatcher instanceof DefaultDispatcher
          ? dispatcher.observeMember(provider, model)
          : { state: 'unavailable', failures: 0 };
      members.push({
        revision: memberRevision(scope.runtime, group.id, m.provider),
        group: group.id,
        provider: m.provider,
        model: model ?? '',
        ...view,
      });
    }
  }
  return {
    observedAt: Date.now(),
    groups: [...visible.keys()],
    coverage: scope.store.coverage(),
    members,
    requests: rows.slice(0, limit).map((row) => describe(row, !!query.requestId)),
    next: rows.length > limit ? rows[limit - 1].last.sequence : undefined,
  };
}

// Opaque identities change on replacement without hashing credentials into a public value.
const revisions = new WeakMap<object, string>();
function identity(value?: object) {
  if (!value) return '-';
  let id = revisions.get(value);
  if (!id) {
    id = crypto.randomUUID();
    revisions.set(value, id);
  }
  return id;
}
export function memberRevision(runtime: Synax, group: string, provider: string) {
  return identity(runtime.getGroup(group)) + ':' + identity(runtime.getProvider(provider));
}
