import {
  AllCandidatesFailedError,
  GatewayRejectionError,
  ProviderExecutionError,
  type AcquiredResourceLease,
  type CandidateError,
  type Dispatcher,
  type DispatcherContext,
  type GroupMember,
  type ExecuteCallback,
  type StreamExecuteCallback,
  type GatewayExecutionMetadata,
  type GatewayExecutionResult,
  type GatewayEvent,
  type GatewayRejection,
  type LanguageTokenUsage,
} from '@synax-ai/sdk';
import { acquireResourceLeases, releaseResourceLeases } from './resource-leases';
import { MemberHealth, failureKind } from './member-health';
import { skipped } from './language-eligibility';
import { candidatePassthroughKey } from './candidate-key';
import { consumeExecutionMetadata, rememberRequestUsage, rememberResolvedCandidate } from './execution-state';
import { standardUsageFromLanguageUsage, unknownStandardUsage } from './usage';

type LeaseTerminalState =
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'timeout'
  | 'partial'
  | 'subscription_lost'
  | 'rejected';

/** Default dispatcher: tries candidates in order until one succeeds */
export class DefaultDispatcher implements Dispatcher {
  readonly name = 'default';
  private readonly health?: MemberHealth;

  constructor(options: { cooldown?: boolean; now?: () => number } = {}) {
    if (options.cooldown !== false) this.health = new MemberHealth(options.now ?? Date.now);
  }

  observeMember(provider: GroupMember['provider'], model: string) {
    return this.health?.snapshot(provider, model) ?? { state: 'unavailable' as const, failures: 0 };
  }

  async dispatch<T>(context: DispatcherContext, candidates: GroupMember[], execute: ExecuteCallback<T>): Promise<T> {
    if (context.trace) context.trace.observed = true;
    const errors: CandidateError[] = [];
    let cooling = false;
    for (let i = 0; i < candidates.length; i++) {
      context.abortSignal?.throwIfAborted();
      const member = candidates[i];
      const model = member.modelId ?? context.requiredModel;
      if (!model) {
        skipped(context.trace, member, 'missing_model');
        continue;
      }
      context.invokedAt = undefined;
      context.executionMode = executionModeForCandidate(context, member);
      // Decision requests require a real primary response before any authorized fallback.
      const health = context.capability === 'language' ? this.health : undefined;
      const finish = health?.begin(member.provider, model);
      if (health && !finish) {
        cooling = true;
        if (context.trace)
          skipped(
            context.trace,
            member,
            health.snapshot(member.provider, model).state === 'probing' ? 'probing' : 'cooldown',
          );
        context.logger.scope('Default').debug(`Skipping cooling upstream: ${member.providerId}`);
        continue;
      }
      let executing = false;
      let upstreamError: unknown;
      const attemptId = `${context.requestId}:${i}`;
      const startedAt = Date.now();
      let attemptLeases: AcquiredResourceLease[] = [];
      let terminalState: LeaseTerminalState = 'success';
      let terminalError: unknown;
      try {
        attemptLeases = await acquireAttemptLeases(context, member, model, attemptId, i);
        await context.emit?.({
          type: 'attempt:start',
          ...attemptEventFields(context, member, model, attemptId, startedAt, i),
        });
        context.abortSignal?.throwIfAborted();
        const logger = context.logger.scope('Default');
        logger.info(`Trying ${member.providerId} / ${model}`);
        executing = true;
        const executed = unwrapExecutionResult(await execute(member.provider, model, undefined, context));
        context.abortSignal?.throwIfAborted();
        const metadata = consumeExecutionMetadata(context) ?? executed.metadata;
        executing = false;
        rememberRequestUsage(context, metadata);
        rememberResolvedCandidate(context, member, model);
        const endedAt = Date.now();
        terminalState = metadata?.partial ? 'partial' : 'success';
        await context.emit?.({
          type: 'attempt:end',
          ...attemptEventFields(context, member, model, attemptId, endedAt, i),
          durationMs: endedAt - startedAt,
          status: 'success',
          terminalState: metadata?.partial ? 'partial' : 'success',
          rawUsage: metadata?.rawUsage,
          standardUsage: metadata?.standardUsage,
          usageQuality: metadata?.dataQuality,
          firstTokenMs: metadata?.firstTokenMs,
          providerDurationMs: metadata?.providerDurationMs,
          finishReason: metadata?.finishReason,
        });
        return executed.value;
      } catch (err) {
        terminalError = err;
        if (executing && !context.abortSignal?.aborted) upstreamError = err;
        const metadata = getErrorMetadata(err);
        terminalState = context.abortSignal?.aborted
          ? 'cancelled'
          : metadata?.partial
            ? 'partial'
            : getAttemptTerminalState(err);
        // Arbitrary exception names/messages may contain credentials; keep them only in the caller's error.
        context.logger.scope('Default').warn(`Execution from ${member.providerId} failed`);
        const endedAt = Date.now();
        await context.emit?.({
          type: 'attempt:end',
          ...attemptEventFields(context, member, model, attemptId, endedAt, i),
          durationMs: endedAt - startedAt,
          status: 'failure',
          terminalState,
          failureKind: context.invokedAt !== undefined && terminalState !== 'cancelled' ? failureKind(err) : undefined,
          errorCategory: 'ExecutionError',
          errorMessage: 'Candidate execution failed',
          rawUsage: metadata?.rawUsage,
          standardUsage: metadata?.standardUsage,
          usageQuality: metadata?.dataQuality,
          firstTokenMs: metadata?.firstTokenMs,
          providerDurationMs: metadata?.providerDurationMs,
          finishReason: metadata?.finishReason,
        });
        context.abortSignal?.throwIfAborted();
        if (err instanceof Error && 'retryable' in err && err.retryable === false) throw err;
        errors.push({ providerId: member.providerId, modelId: member.modelId, error: err as Error, attemptIndex: i });
      } finally {
        finish?.(terminalState === 'success', upstreamError);
        await releaseResourceLeases(context, attemptLeases, terminalState, terminalError, {
          requestId: context.requestId,
          scope: 'attempt',
          state: context.state,
          attemptId,
          attemptIndex: i,
          resolvedProvider: member.providerId,
          resolvedModel: model,
        });
      }
    }
    if (cooling && !errors.length)
      throw new GatewayRejectionError({
        kind: 'capacity_exceeded',
        reason: 'All eligible members are cooling down',
        requestId: context.requestId,
      });
    throwCandidateFailures(context, errors);
  }

  async *dispatchStream<T>(
    context: DispatcherContext,
    candidates: GroupMember[],
    execute: StreamExecuteCallback<T>,
  ): AsyncGenerator<T, void, unknown> {
    if (context.trace) context.trace.observed = true;
    const errors: CandidateError[] = [];
    let cooling = false;
    for (let i = 0; i < candidates.length; i++) {
      context.abortSignal?.throwIfAborted();
      const member = candidates[i];
      const model = member.modelId ?? context.requiredModel;
      if (!model) {
        skipped(context.trace, member, 'missing_model');
        continue;
      }
      context.invokedAt = undefined;
      context.executionMode = executionModeForCandidate(context, member);
      // Decision requests require a real primary response before any authorized fallback.
      const health = context.capability === 'language' ? this.health : undefined;
      const finish = health?.begin(member.provider, model);
      if (health && !finish) {
        cooling = true;
        if (context.trace)
          skipped(
            context.trace,
            member,
            health.snapshot(member.provider, model).state === 'probing' ? 'probing' : 'cooldown',
          );
        context.logger.scope('Default').debug(`Skipping cooling upstream: ${member.providerId}`);
        continue;
      }
      let executing = false;
      let upstreamError: unknown;
      const attemptId = `${context.requestId}:${i}`;
      const startedAt = Date.now();
      let yielded = false;
      let attemptLeases: AcquiredResourceLease[] = [];
      let terminalState: LeaseTerminalState = 'cancelled';
      let terminalError: unknown;
      let attemptEnded = false;
      let firstTokenMs: number | undefined;
      let metadata: GatewayExecutionMetadata | undefined;
      try {
        attemptLeases = await acquireAttemptLeases(context, member, model, attemptId, i);
        await context.emit?.({
          type: 'attempt:start',
          ...attemptEventFields(context, member, model, attemptId, startedAt, i),
        });
        context.abortSignal?.throwIfAborted();
        const logger = context.logger.scope('Default');
        logger.info(`Trying stream from ${member.providerId} / ${model}`);
        executing = true;
        for await (const chunk of execute(member.provider, model, undefined, context)) {
          context.abortSignal?.throwIfAborted();
          if (firstTokenMs === undefined && isTokenChunk(chunk)) {
            firstTokenMs = Date.now() - startedAt;
            await context.emit?.({
              type: 'stream:milestone',
              ...attemptEventFields(context, member, model, attemptId, Date.now(), i),
              firstTokenMs,
              metadata: { milestone: 'first_token' },
            });
          }
          metadata = mergeMetadata(metadata, getStreamChunkMetadata(chunk));
          yielded = true;
          yield chunk;
        }
        context.abortSignal?.throwIfAborted();
        metadata ??= {
          standardUsage: unknownStandardUsage(),
          dataQuality: 'unknown',
          firstTokenMs,
        };
        metadata.firstTokenMs ??= firstTokenMs;
        executing = false;
        rememberRequestUsage(context, metadata);
        rememberResolvedCandidate(context, member, model);
        const endedAt = Date.now();
        terminalState = metadata.partial ? 'partial' : 'success';
        await context.emit?.({
          type: 'attempt:end',
          ...attemptEventFields(context, member, model, attemptId, endedAt, i),
          durationMs: endedAt - startedAt,
          status: 'success',
          terminalState: metadata.partial ? 'partial' : 'success',
          rawUsage: metadata.rawUsage,
          standardUsage: metadata.standardUsage,
          usageQuality: metadata.dataQuality,
          firstTokenMs: metadata.firstTokenMs,
          providerDurationMs: metadata.providerDurationMs,
          finishReason: metadata.finishReason,
        });
        attemptEnded = true;
        return;
      } catch (err) {
        terminalError = err;
        if (executing && !context.abortSignal?.aborted) upstreamError = err;
        metadata = mergeMetadata(metadata, getErrorMetadata(err));
        terminalState = context.abortSignal?.aborted
          ? 'cancelled'
          : metadata?.partial
            ? 'partial'
            : getAttemptTerminalState(err);
        if (context.trace && firstTokenMs !== undefined) context.trace.interruptedAfterOutput = true;
        context.logger.scope('Default').warn(`Stream from ${member.providerId} failed`);
        const endedAt = Date.now();
        await context.emit?.({
          type: 'attempt:end',
          ...attemptEventFields(context, member, model, attemptId, endedAt, i),
          durationMs: endedAt - startedAt,
          status: 'failure',
          terminalState,
          failureKind: context.invokedAt !== undefined && terminalState !== 'cancelled' ? failureKind(err) : undefined,
          errorCategory: 'ExecutionError',
          errorMessage: 'Candidate stream failed',
          rawUsage: metadata?.rawUsage,
          standardUsage: metadata?.standardUsage,
          usageQuality: metadata?.dataQuality,
          firstTokenMs: metadata?.firstTokenMs ?? firstTokenMs,
          providerDurationMs: metadata?.providerDurationMs,
          finishReason: metadata?.finishReason,
        });
        attemptEnded = true;
        context.abortSignal?.throwIfAborted();
        if (err instanceof Error && 'retryable' in err && err.retryable === false) throw err;
        errors.push({ providerId: member.providerId, modelId: member.modelId, error: err as Error, attemptIndex: i });
        if (yielded) throw err;
      } finally {
        finish?.(terminalState === 'success', upstreamError);
        try {
          if (!attemptEnded) {
            const endedAt = Date.now();
            await context.emit?.({
              type: 'attempt:end',
              ...attemptEventFields(context, member, model, attemptId, endedAt, i),
              durationMs: endedAt - startedAt,
              status: 'failure',
              terminalState,
              rawUsage: metadata?.rawUsage,
              standardUsage: metadata?.standardUsage,
              usageQuality: metadata?.dataQuality,
              firstTokenMs: metadata?.firstTokenMs ?? firstTokenMs,
              providerDurationMs: metadata?.providerDurationMs,
              finishReason: metadata?.finishReason,
            });
          }
        } finally {
          await releaseResourceLeases(context, attemptLeases, terminalState, terminalError, {
            requestId: context.requestId,
            scope: 'attempt',
            state: context.state,
            attemptId,
            attemptIndex: i,
            resolvedProvider: member.providerId,
            resolvedModel: model,
          });
        }
      }
    }
    if (cooling && !errors.length)
      throw new GatewayRejectionError({
        kind: 'capacity_exceeded',
        reason: 'All eligible members are cooling down',
        requestId: context.requestId,
      });
    throwCandidateFailures(context, errors);
  }
}

function throwCandidateFailures(context: DispatcherContext, errors: CandidateError[]): never {
  const rejections = errors.map((candidate) =>
    candidate.error instanceof GatewayRejectionError ? candidate.error.rejection : undefined,
  );
  if (rejections.length > 0 && rejections.every(Boolean)) {
    throw new GatewayRejectionError(mergeCandidateRejections(context, rejections as GatewayRejection[]));
  }
  throw new AllCandidatesFailedError(errors);
}

function mergeCandidateRejections(context: DispatcherContext, rejections: GatewayRejection[]): GatewayRejection {
  const first = rejections[0];
  if (rejections.length === 1) {
    return { ...first, requestId: first.requestId ?? context.requestId };
  }
  return {
    ...first,
    requestId: first.requestId ?? context.requestId,
    scope: context.groupId ? `group:${context.groupId}` : first.scope,
    reason: `All ${rejections.length} candidate(s) rejected by gateway controls`,
    limits: rejections.flatMap((rejection) => rejection.limits ?? []),
    metadata: {
      ...first.metadata,
      candidateRejections: rejections.map((rejection) => ({
        kind: rejection.kind,
        reason: rejection.reason,
        scope: rejection.scope,
        retryAfterMs: rejection.retryAfterMs,
        resetAt: rejection.resetAt,
        limit: rejection.limit,
        used: rejection.used,
        remaining: rejection.remaining,
      })),
    },
  };
}

async function acquireAttemptLeases(
  context: DispatcherContext,
  member: GroupMember,
  model: string,
  attemptId: string,
  attemptIndex: number,
): Promise<AcquiredResourceLease[]> {
  return acquireResourceLeases(context, {
    requestId: context.requestId,
    scope: 'attempt',
    groupId: context.groupId,
    requestedModel: context.requestedModel,
    resolvedProvider: member.providerId,
    resolvedModel: model,
    capability: context.capability,
    caller: context.caller,
    attemptId,
    attemptIndex,
    state: context.state,
  });
}

function getAttemptTerminalState(error: unknown): LeaseTerminalState {
  if (error instanceof GatewayRejectionError) return 'rejected';
  if ((error as Error).name === 'AbortError') return 'cancelled';
  if ((error as Error).name === 'TimeoutError') return 'timeout';
  return 'failure';
}

function unwrapExecutionResult<T>(result: T | GatewayExecutionResult<T>): GatewayExecutionResult<T> {
  if (isGatewayExecutionResult(result)) return result;
  return { gatewayExecutionResult: true, value: result };
}

function isGatewayExecutionResult<T>(value: T | GatewayExecutionResult<T>): value is GatewayExecutionResult<T> {
  return Boolean(value && typeof value === 'object' && 'gatewayExecutionResult' in value);
}

function getErrorMetadata(error: unknown): GatewayExecutionMetadata | undefined {
  if (error instanceof ProviderExecutionError) return error.metadata;
  if (error && typeof error === 'object' && 'metadata' in error) {
    return (error as { metadata?: GatewayExecutionMetadata }).metadata;
  }
  return undefined;
}

function attemptEventFields(
  context: DispatcherContext,
  member: GroupMember,
  model: string,
  attemptId: string,
  timestamp: number,
  attemptIndex: number,
): Omit<GatewayEvent, 'type'> {
  return {
    requestId: context.requestId,
    attemptId,
    attemptIndex,
    invokedAt: context.invokedAt,
    timestamp,
    groupId: context.groupId,
    requestedModel: context.requestedModel,
    resolvedProvider: member.providerId,
    resolvedModel: model,
    capability: context.capability,
    dispatcher: context.dispatcher,
    executionMode: context.executionMode,
    passthroughMode: context.passthroughMode,
    caller: context.caller,
  };
}

function isTokenChunk(chunk: unknown): boolean {
  if (!chunk || typeof chunk !== 'object' || !('type' in chunk)) return true;
  const type = (chunk as { type?: string }).type;
  if (type === 'text-delta' || type === 'reasoning-delta' || type === 'tool-input-delta')
    return !('delta' in chunk) || !!chunk.delta;
  return type === 'content-part';
}

function getStreamChunkMetadata(chunk: unknown): GatewayExecutionMetadata | undefined {
  if (!chunk || typeof chunk !== 'object' || !('type' in chunk)) return undefined;
  const part = chunk as {
    type?: string;
    usage?: LanguageTokenUsage;
    providerMetadata?: GatewayExecutionMetadata['providerMetadata'];
    finishReason?: string;
  };
  if (part.type !== 'finish') return undefined;
  return {
    rawUsage: part.usage ?? null,
    standardUsage: standardUsageFromLanguageUsage(part.usage),
    providerMetadata: part.providerMetadata,
    finishReason: part.finishReason,
    dataQuality: part.usage ? 'mapped' : 'unknown',
  };
}

function mergeMetadata(
  existing: GatewayExecutionMetadata | undefined,
  next: GatewayExecutionMetadata | undefined,
): GatewayExecutionMetadata | undefined {
  if (!existing) return next;
  if (!next) return existing;
  return { ...existing, ...next };
}

function executionModeForCandidate(
  context: DispatcherContext,
  member: GroupMember,
): DispatcherContext['executionMode'] {
  const passthroughKeys = context.state.passthroughCandidateKeys;
  if (!passthroughKeys?.length) return context.executionMode ?? 'normalized';
  return passthroughKeys.includes(candidatePassthroughKey(member)) ? 'passthrough' : 'normalized';
}
