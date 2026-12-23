import { modelList, removesReference } from './model-config';
import { CatalogProvider } from '@synax-ai/core';
import { checkMember, cancelChecks, type CheckInput, type CheckResult } from './checks';
import { costs, priceAtStart, type PriceList, type CostQuery, type CostReport } from './costs';
import type { DispatchTrace, GatewayEvent } from '@synax-ai/sdk';
import { inspect, type DiagnosticQuery, type Diagnostics } from './diagnostics';
import { InMemoryTelemetryStore } from './telemetry-store';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { noopLogger } from '@nerax-ai/logger';
import { Synax, DefaultDispatcher, validateMessages } from '@synax-ai/core';
import type { Provider, LanguageRequest, LanguageStreamPart, GroupConfig } from '@synax-ai/sdk';
import { z } from 'zod';

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const revision = z.number().int().nonnegative();
const provider = z.strictObject({
  models: modelList.optional(),
  id,
  protocol: z.enum(['openai-chat', 'openai-responses', 'anthropic']),
  baseURL: z
    .url()
    .max(2048)
    .refine((value) => {
      const u = new URL(value);
      return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.hash && !u.search;
    }),
});
const member = z.strictObject({
  provider: id,
  model: z.string().regex(/^[\w.:/-]{1,192}$/),
  capabilities: z.array(z.enum(['tools', 'structured-output', 'vision'])).max(3),
  limits: z
    .strictObject({ context: z.number().int().positive(), output: z.number().int().positive() })
    .refine((l) => l.context >= l.output)
    .optional(),
});
const group = z.strictObject({ id, members: z.array(member).min(1).max(32) });
export const gatewayChangeSchema = z.discriminatedUnion('action', [
  provider.extend({
    action: z.literal('provider'),
    revision,
    apiKey: z
      .string()
      .regex(/^[!-~]{1,4096}$/)
      .optional()
      .meta({ writeOnly: true }),
  }),
  group.extend({ action: z.literal('group'), revision }),
  z.strictObject({ action: z.enum(['deleteProvider', 'deleteGroup', 'revoke']), revision, id }),
]);
const storedGroup = group.extend({ ref: z.uuid() });
const stateSchema = z.strictObject({
  revision,
  providers: z.array(provider).max(128),
  groups: z.array(storedGroup).max(256),
  credentials: z.array(z.strictObject({ id, apiKey: z.string() })).max(128),
});
const counters = { calls: revision, failures: revision, tokens: revision, lastAt: revision };
export const gatewayViewSchema = z.strictObject({
  revision,
  providers: z.array(provider.extend({ configured: z.boolean(), ...counters })),
  groups: z.array(storedGroup.extend({ ready: z.boolean(), ...counters })),
});
type State = z.infer<typeof stateSchema>;
export type GatewayView = z.infer<typeof gatewayViewSchema>;
export type GatewayChange = z.infer<typeof gatewayChangeSchema>;
export type RequiredCapability = 'tools' | 'structured-output' | 'vision';
export interface ModelGateway {
  check?(input: CheckInput, signal?: AbortSignal): Promise<CheckResult>;
  costs?(query?: CostQuery): Promise<CostReport>;
  diagnostics?(query?: DiagnosticQuery): Promise<Diagnostics>;
  snapshot(): Promise<GatewayView>;
  change(input: GatewayChange): Promise<GatewayView>;
  stream(
    request: LanguageRequest,
    ref: string,
    required?: readonly RequiredCapability[],
  ): AsyncGenerator<LanguageStreamPart>;
}
export interface ManagedOptions {
  prices?: PriceList;
  file?: string;
  key: Uint8Array;
  /** The trusted host supplies existing protocol plugins with its own egress policy. */
  provider: (config: z.infer<typeof provider>, apiKey: string) => Provider;
}

function read(file: string | undefined, key: Uint8Array): State {
  if (key.length !== 32) throw Error('invalid_gateway_key');
  if (file) {
    try {
      const bytes = readFileSync(file);
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return stateSchema.parse(
        JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString()),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('gateway_store_invalid');
    }
  }
  return { revision: 0, providers: [], groups: [], credentials: [] };
}

// Single writer, one authenticated commit for configuration and its referenced secrets.
function persist(file: string, key: Uint8Array, state: State) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
  const tmp = file + '.' + randomUUID();
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, Buffer.concat([iv, cipher.getAuthTag(), encrypted]));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function update(current: State, input: GatewayChange) {
  if (input.revision !== current.revision) throw Error('gateway_conflict');
  const state = structuredClone(current);
  state.revision++;
  const existing = state.providers.find((p) => p.id === input.id);
  const binding = state.groups.find((g) => g.id === input.id);
  if (input.action === 'group' || input.action === 'deleteGroup') {
    state.groups = state.groups.filter((g) => g.id !== input.id);
    if (input.action === 'group') {
      if (new Set(input.members.map((m) => m.provider + '|' + m.model)).size !== input.members.length)
        throw Error('duplicate_member');
      if (input.members.some((m) => !state.providers.some((p) => p.id === m.provider))) throw Error('unknown_provider');
      state.groups.push({ id: input.id, members: input.members, ref: binding?.ref ?? randomUUID() });
    } else if (!binding) throw Error('unknown_group');
  } else {
    if (input.action === 'provider') {
      const { id, protocol, baseURL, apiKey } = input;
      if (!apiKey && (!existing || existing.baseURL !== baseURL || existing.protocol !== protocol))
        throw Error('new_key_required');
      state.providers = state.providers.filter((p) => p.id !== id);
      const models = input.models ?? existing?.models;
      if (models && removesReference(id, existing?.models ?? [], models, state.groups)) throw Error('model_in_use');
      state.providers.push({ id, protocol, baseURL, ...(models ? { models } : {}) });
    } else if (!existing) throw Error('unknown_provider');
    if (input.action === 'deleteProvider') {
      if (state.groups.some((g) => g.members.some((m) => m.provider === input.id))) throw Error('provider_in_use');
      state.providers = state.providers.filter((p) => p.id !== input.id);
    }
    if (input.action !== 'provider' || input.apiKey)
      state.credentials = state.credentials.filter((c) => c.id !== input.id);
    if (input.action === 'provider' && input.apiKey) state.credentials.push({ id: input.id, apiKey: input.apiKey });
  }
  return stateSchema.parse(state);
}

const empty = () => ({ calls: 0, failures: 0, tokens: 0, lastAt: 0 });
export class ManagedGateway implements ModelGateway {
  #state: State;
  #runtime: Synax;
  #closed = false;
  #events = new InMemoryTelemetryStore();
  async check(input: CheckInput, signal?: AbortSignal) {
    if (this.#closed) throw Error('gateway_closed');
    const runtime = this.#runtime;
    if (this.#active.size >= 128) return { status: 'busy' as const };
    return checkMember({ runtime, store: this.#events }, input, signal, (event) =>
      this.#capture(event, { skipped: [] }, runtime),
    );
  }
  async costs(query?: CostQuery) {
    if (this.#closed) throw Error('gateway_closed');
    return costs({ runtime: this.#runtime, store: this.#events }, query);
  }
  async diagnostics(query?: DiagnosticQuery) {
    if (this.#closed) throw Error('gateway_closed');
    return inspect({ runtime: this.#runtime, store: this.#events }, query);
  }
  #capture(event: GatewayEvent, extra: DispatchTrace, runtime: Synax) {
    const {
      type,
      validation,
      requestId,
      attemptId,
      timestamp,
      groupId,
      requestedModel,
      resolvedProvider,
      resolvedModel,
      capability,
      durationMs,
      status,
      terminalState,
      firstTokenMs,
      failureKind,
      invokedAt,
      resultSource,
      standardUsage,
      usageQuality,
    } = event;
    let trace = event.trace;
    if (type === 'request:end' && extra.skipped.length) {
      const all = [...extra.skipped, ...(trace?.skipped ?? [])];
      trace = {
        ...trace,
        skipped: all.slice(0, 64),
        truncated: extra.truncated || trace?.truncated || all.length > 64,
      };
    }
    const stored = this.#events.append({
      type,
      validation,
      requestId,
      attemptId,
      timestamp,
      groupId,
      requestedModel,
      resolvedProvider,
      resolvedModel,
      capability,
      durationMs,
      status,
      terminalState,
      firstTokenMs,
      failureKind,
      invokedAt,
      resultSource,
      standardUsage,
      usageQuality,
      finishReason: event.finishReason,
      endpointProtocol: event.endpointProtocol,
      providerDurationMs: event.providerDurationMs,
      dispatcher: event.dispatcher,
      executionMode: event.executionMode,
      trace,
    });
    priceAtStart(stored, runtime, this.#options.prices);
  }
  #stats = new Map<string, ReturnType<typeof empty>>();
  #active = new Map<AbortController, Set<string>>();
  #options: ManagedOptions;
  #dispatcher = new DefaultDispatcher();
  #providers = new Map<string, Provider>();
  constructor(options: ManagedOptions) {
    this.#options = options;
    this.#state = read(options.file, options.key);
    [this.#runtime, this.#providers] = this.#create(this.#state);
  }
  #create(state: State) {
    const providers = state.credentials.map(({ id, apiKey }) => {
      const config = state.providers.find((p) => p.id === id)!;
      const old = this.#state.providers.find((p) => p.id === id);
      const retained = this.#providers.get(id);
      if (
        retained &&
        old?.protocol === config.protocol &&
        old.baseURL === config.baseURL &&
        this.#state.credentials.find((c) => c.id === id)?.apiKey === apiKey
      )
        return retained;
      const value = this.#options.provider({ ...config }, apiKey);
      if (value.id !== id || !value.language) throw Error('invalid_host_provider');
      return value;
    });
    const groups: GroupConfig[] = state.groups
      .map((g) => ({
        id: g.id,
        members: g.members
          .filter((m) => providers.some((p) => p.id === m.provider))
          .map((m) => ({
            provider: m.provider,
            model: m.model,
            metadata: {
              capabilities: {
                tools: m.capabilities.includes('tools'),
                jsonSchema: m.capabilities.includes('structured-output'),
                attachment: m.capabilities.includes('vision'),
              },
              ...(m.limits ? { limits: { ...m.limits } } : {}),
            },
          })),
      }))
      .filter((g) => g.members.length);
    const runtime = new Synax({
      providers: providers.map((p) => {
        const models = state.providers.find((c) => c.id === p.id)?.models;
        return models ? new CatalogProvider(p, models) : p;
      }),
      dispatchers: [this.#dispatcher],
      groups,
      logger: noopLogger,
      recorders: [
        (event) => {
          if (event.type !== 'attempt:end' || event.invokedAt === undefined || !event.resolvedProvider) return;
          const usage = event.rawUsage as
            | { inputTokens?: { total?: number }; outputTokens?: { total?: number } }
            | undefined;
          this.#record(
            'p:' + event.resolvedProvider,
            event.status !== 'success',
            (usage?.inputTokens?.total ?? 0) + (usage?.outputTokens?.total ?? 0),
          );
        },
      ],
    });
    return [runtime, new Map(providers.map((p) => [p.id, p]))] as const;
  }
  #record(key: string, failed: boolean, tokens: number) {
    if (!this.#state.groups.some((g) => g.ref === key) && !this.#state.providers.some((p) => 'p:' + p.id === key))
      return;
    const value = this.#stats.get(key) ?? empty();
    value.calls++;
    value.failures += Number(failed);
    value.lastAt = Date.now();
    if (Number.isSafeInteger(tokens) && tokens >= 0) value.tokens += tokens;
    this.#stats.set(key, value);
  }
  async snapshot() {
    if (this.#closed) throw Error('gateway_closed');
    const { revision, providers, groups, credentials } = this.#state;
    const configured = (id: string) => credentials.some((c) => c.id === id);
    return gatewayViewSchema.parse({
      revision,
      providers: providers.map((p) => ({
        ...p,
        configured: configured(p.id),
        ...(this.#stats.get('p:' + p.id) ?? empty()),
      })),
      groups: groups.map((g) => ({
        ...g,
        ready: g.members.some((m) => configured(m.provider)),
        ...(this.#stats.get(g.ref) ?? empty()),
      })),
    });
  }
  async change(input: GatewayChange) {
    if (this.#closed) throw Error('gateway_closed');
    const change = gatewayChangeSchema.parse(input);
    const next = update(this.#state, change);
    const [candidate, providers] = this.#create(next);
    try {
      if (this.#options.file) persist(this.#options.file, this.#options.key, next);
    } catch {
      await candidate.close();
      throw Error('gateway_write_failed');
    }
    const previous = this.#runtime;
    cancelChecks(previous);
    this.#runtime = candidate;
    this.#providers = providers;
    this.#state = next;
    for (const [controller, keys] of this.#active) {
      if (keys.has((change.action === 'group' || change.action === 'deleteGroup' ? 'g:' : 'p:') + change.id))
        controller.abort();
    }
    const keep = new Set([...next.groups.map((g) => g.ref), ...next.providers.map((p) => 'p:' + p.id)]);
    for (const key of this.#stats.keys()) if (!keep.has(key)) this.#stats.delete(key);
    void previous.close().catch(() => {});
    return this.snapshot();
  }
  async *stream(
    request: LanguageRequest,
    ref: string,
    required?: readonly RequiredCapability[],
  ): AsyncGenerator<LanguageStreamPart> {
    const group = this.#state.groups.find((g) => g.id === request.model && g.ref === ref);
    if (!group || this.#closed) throw Error('group_unavailable');
    if (this.#active.size >= 128) throw Error('gateway_busy');
    const controller = new AbortController();
    const abortSignal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(120000),
      ...(request.abortSignal ? [request.abortSignal] : []),
    ]);
    this.#active.set(controller, new Set(['g:' + group.id, ...group.members.map((m) => 'p:' + m.provider)]));
    let success = false,
      tokens = 0;
    try {
      const {
        model,
        messages,
        maxOutputTokens,
        temperature,
        tools,
        toolChoice,
        responseFormat,
        reasoning,
        topP,
        topK,
        stopSequences,
      } = request;
      if (maxOutputTokens !== undefined && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0))
        throw Error();
      const input = {
        model,
        messages: validateMessages(messages),
        maxOutputTokens,
        temperature,
        tools,
        toolChoice,
        responseFormat,
        reasoning,
        topP,
        topK,
        stopSequences,
        abortSignal,
      };
      let finish: LanguageStreamPart | undefined;
      const checks = (required ?? []).map(
        (cap) => (({ tools: 'tools', 'structured-output': 'jsonSchema', vision: 'attachment' }) as const)[cap],
      );
      const extra: DispatchTrace = { skipped: [] };
      const runtime = this.#runtime;
      for await (const part of runtime.language.stream(input, {
        recorders: [(event) => this.#capture(event, extra, runtime)],
        policies: [
          (_envelope, candidates) => ({
            candidates: candidates.filter((candidate) => {
              const declared = candidate.config?.metadata?.capabilities as Record<string, unknown>;
              const local = candidate.provider.models?.find((m) => m.id === candidate.modelId);
              const missing = checks.find(
                (key) =>
                  declared[key] !== true ||
                  local?.capabilities?.[key] === false ||
                  (key === 'attachment' && local?.modalities?.input && !local.modalities.input.includes('image')),
              );
              if (!missing) return true;
              if (extra.skipped.length < 64)
                extra.skipped.push({
                  provider: candidate.providerId,
                  model: candidate.modelId,
                  reason: missing === 'tools' ? 'tools' : missing === 'jsonSchema' ? 'structured_output' : 'modality',
                  timestamp: Date.now(),
                });
              else extra.truncated = true;
              return false;
            }),
          }),
        ],
      })) {
        abortSignal.throwIfAborted();
        if (finish || part.type === 'error') throw Error();
        if (part.type === 'finish') {
          tokens = (part.usage?.inputTokens?.total ?? 0) + (part.usage?.outputTokens?.total ?? 0);
          finish = part;
          continue;
        }
        yield part;
      }
      abortSignal.throwIfAborted();
      if (!finish) throw Error();
      success = true;
      yield finish;
    } catch {
      throw Error('gateway_inference_failed');
    } finally {
      controller.abort();
      this.#active.delete(controller);
      this.#record(group.ref, !success, tokens);
    }
  }
  async close() {
    this.#closed = true;
    cancelChecks(this.#runtime);
    for (const c of this.#active.keys()) c.abort();
    await this.#runtime.close();
  }
}
