import {
  GatewayRejectionError,
  SynaxError,
  redactSecrets,
  type Dispatcher,
  type DispatchTrace,
  type DispatcherContext,
  type GroupMember,
  type ExecuteCallback,
  type StreamExecuteCallback,
  type LanguageRequest,
  type Logger,
  type Provider,
  type GroupConfig,
  type CapabilityType,
  type CallerIdentity,
  type EnhancerHook,
  type GatewayRequestEnvelope,
  type PassthroughMode,
  type PolicyHook,
  type ProtocolId,
  type Recorder,
  type PassthroughEvaluation,
  type GatewayPipelineOptions,
  type GatewayRejection,
  type GatewayExecutionResult,
  type EventTerminalState,
  type AcquiredResourceLease,
  type ResourceLeaseContext,
  type ResourceLeaseHook,
  type ResponseHook,
  type ShortCircuitResult,
} from '@synax-ai/sdk';
import { acquireResourceLeases, releaseResourceLeases } from './resource-leases';
import { eligibleLanguageMembers } from './language-eligibility';
import { candidatePassthroughKey } from './candidate-key';
import {
  getRequestFirstTokenMs,
  getRequestFinishReason,
  getRequestProviderDurationMs,
  getRequestRawUsage,
  getRequestRejection,
  getRequestStandardUsage,
  getRequestUsageQuality,
  getShortCircuit,
  getShortCircuitSource,
  markPassthroughDowngraded,
  metadataFromState,
  rememberExecutionMetadata,
  rememberRequestRejection,
  rememberShortCircuit,
  requestMetadataFromState,
} from './execution-state';
import { getMemberPublicId, memberMatches, resolveModel } from './model-resolver';
import { evaluatePassthrough } from './passthrough';

interface PassthroughPlan {
  executionMode: 'normalized' | 'passthrough';
  candidates: GroupMember[];
  reason?: string;
  passthroughCandidateKeys?: string[];
}

type LeaseTerminalState = EventTerminalState | 'rejected';

type ActiveDispatcherContext = DispatcherContext & {
  groupId: string;
  requestedModel: string;
  dispatcher: string;
};

interface PreparedDispatch<TRequest> {
  context: ActiveDispatcherContext;
  filteredCandidates: GroupMember[];
  checkMember?: (provider: Provider, model: string) => void;
  dispatcher: Dispatcher;
  request: TRequest | undefined;
  shortCircuit?: ShortCircuitResult<TRequest>;
}

interface DispatcherSelection {
  dispatcherRef: string;
  dispatcher: Dispatcher;
}

interface EnhancerPhaseResult<TRequest> {
  request: TRequest | undefined;
  semanticMutation: boolean;
}

interface RequestEndOptions<TRequest> {
  trace?: DispatchTrace;
  requestId: string;
  startedAt: number;
  modelId: string;
  capability: CapabilityType;
  options?: GatewayPipelineOptions<TRequest>;
  context?: DispatcherContext;
  status: 'success' | 'failure';
  terminalState?: LeaseTerminalState;
  rejection?: GatewayRejection;
  includeFirstTokenMs?: boolean;
}

export interface DispatcherRunnerDeps {
  providers: Map<string, Provider>;
  groups: Map<string, GroupConfig>;
  groupIdIndex?: Map<string, string>;
  dispatchers: Map<string, Dispatcher>;
  logger: Logger;
  policies?: PolicyHook[];
  enhancers?: EnhancerHook[];
  resourceLeases?: ResourceLeaseHook[];
  responseHooks?: ResponseHook[];
  recorders?: Recorder[];
  caller?: CallerIdentity;
  passthroughMode?: PassthroughMode;
  endpointProtocol?: ProtocolId;
}

export class DispatcherRunner {
  private eventSequence = 0;

  constructor(private deps: DispatcherRunnerDeps) {}

  async dispatch<T, TRequest = unknown>(
    modelId: string,
    capability: CapabilityType,
    execute: ExecuteCallback<T>,
    request?: TRequest,
    options?: GatewayPipelineOptions<TRequest>,
  ): Promise<T> {
    const requestId = options?.requestId ?? crypto.randomUUID();
    const start = Date.now();
    const trace: DispatchTrace | undefined =
      capability === 'language' && (options?.recorders?.length || this.deps.recorders?.length)
        ? { skipped: [], stream: false }
        : undefined;
    await this.recordRequestStart(requestId, start, modelId, capability, options);
    let context: DispatcherContext | undefined;
    let requestLeases: AcquiredResourceLease[] = [];
    let terminalState: LeaseTerminalState = 'success';
    let terminalError: unknown;
    try {
      const prepared = await this.prepareDispatch(requestId, modelId, capability, trace, request, options);
      context = prepared.context;
      requestLeases = await this.acquireLeases(context, 'request');
      const result = prepared.shortCircuit
        ? prepared.shortCircuit
        : await prepared.dispatcher.dispatch(context, prepared.filteredCandidates, (provider, model, _request, ctx) => {
            prepared.checkMember?.(provider, model);
            return execute(provider, model, prepared.request, ctx);
          });
      const processed = await this.applyResponseHooks(context, result, options?.responseHooks);
      await this.recordRequestEnd({
        trace,
        requestId,
        startedAt: start,
        modelId,
        capability,
        options,
        context,
        status: 'success',
        includeFirstTokenMs: true,
      });
      return processed;
    } catch (error) {
      const rejection = getGatewayRejection(error);
      rememberRequestRejection(context, rejection);
      terminalState = getTerminalState(context, error);
      terminalError = error;
      await this.recordRequestEnd({
        trace,
        requestId,
        startedAt: start,
        modelId,
        capability,
        options,
        context,
        status: 'failure',
        terminalState,
        rejection,
      });
      throw error;
    } finally {
      await this.releaseLeases(context, requestLeases, terminalState, terminalError);
    }
  }

  async *dispatchStream<T, TRequest = unknown>(
    modelId: string,
    capability: CapabilityType,
    execute: StreamExecuteCallback<T>,
    request?: TRequest,
    options?: GatewayPipelineOptions<TRequest>,
  ): AsyncGenerator<T, void, unknown> {
    const requestId = options?.requestId ?? crypto.randomUUID();
    const start = Date.now();
    const trace: DispatchTrace | undefined =
      capability === 'language' && (options?.recorders?.length || this.deps.recorders?.length)
        ? { skipped: [], stream: true }
        : undefined;
    await this.recordRequestStart(requestId, start, modelId, capability, options);
    let context: DispatcherContext | undefined;
    let requestLeases: AcquiredResourceLease[] = [];
    let streamLeases: AcquiredResourceLease[] = [];
    let terminalState: LeaseTerminalState = 'success';
    let terminalError: unknown;
    let requestEnded = false;
    try {
      const prepared = await this.prepareDispatch(requestId, modelId, capability, trace, request, options, true);
      context = prepared.context;
      requestLeases = await this.acquireLeases(context, 'request');
      streamLeases = await this.acquireLeases(context, 'stream');
      if (prepared.shortCircuit) {
        const processed = await this.applyResponseHooks<T | AsyncIterable<T>>(
          context,
          prepared.shortCircuit,
          options?.responseHooks,
        );
        if (isAsyncIterable(processed)) {
          yield* processed;
        } else if (processed !== undefined) {
          yield processed;
        }
      } else {
        yield* prepared.dispatcher.dispatchStream(
          context,
          prepared.filteredCandidates,
          (provider, model, _request, ctx) => {
            prepared.checkMember?.(provider, model);
            return execute(provider, model, prepared.request, ctx);
          },
        );
        await this.applyResponseHooks(
          context,
          {
            gatewayExecutionResult: true,
            value: undefined,
            metadata: metadataFromState(context),
          },
          options?.responseHooks,
        );
      }
      await this.recordRequestEnd({
        trace,
        requestId,
        startedAt: start,
        modelId,
        capability,
        options,
        context,
        status: 'success',
        includeFirstTokenMs: true,
      });
      requestEnded = true;
    } catch (error) {
      const rejection = getGatewayRejection(error);
      rememberRequestRejection(context, rejection);
      terminalState = getTerminalState(context, error);
      terminalError = error;
      await this.recordRequestEnd({
        trace,
        requestId,
        startedAt: start,
        modelId,
        capability,
        options,
        context,
        status: 'failure',
        terminalState,
        rejection,
      });
      requestEnded = true;
      throw error;
    } finally {
      try {
        if (context && !requestEnded) {
          terminalState = 'cancelled';
          terminalError = terminalError ?? new Error('stream cancelled by consumer');
          await this.recordRequestEnd({
            trace,
            requestId,
            startedAt: start,
            modelId,
            capability,
            options,
            context,
            status: 'failure',
            terminalState: 'cancelled',
            includeFirstTokenMs: true,
          });
        }
      } finally {
        try {
          await this.releaseLeases(context, streamLeases, terminalState, terminalError);
        } finally {
          await this.releaseLeases(context, requestLeases, terminalState, terminalError);
        }
      }
    }
  }

  private async prepareDispatch<TRequest>(
    requestId: string,
    modelId: string,
    capability: CapabilityType,
    trace: DispatchTrace | undefined,
    request?: TRequest,
    options?: GatewayPipelineOptions<TRequest>,
    stream = false,
  ): Promise<PreparedDispatch<TRequest>> {
    if (capability !== 'language' && capability !== 'decision')
      throw new Error(`Unsupported capability: ${capability}`);
    const { groupId, group, requiredModel, requiredMember } = resolveModel(
      this.deps.groups,
      modelId,
      this.deps.groupIdIndex,
    );
    const { logger, providers } = this.deps;

    const candidates = this.buildCandidates(group, providers, logger);
    if (candidates.length === 0) throw new Error(`No valid providers in group: ${groupId}`);

    const { dispatcherRef, dispatcher } = this.selectDispatcher(groupId, group);
    const context = this.createDispatchContext({
      requestId,
      groupId,
      modelId,
      capability,
      requiredModel,
      dispatcherRef,
      options,
    });

    context.trace = trace;
    const signal = (request as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
    if (signal) {
      context.abortSignal = signal;
      signal.throwIfAborted();
    }
    let filteredCandidates = this.filterRequiredModelCandidates(groupId, candidates, requiredModel, requiredMember);
    const envelope = this.createRequestEnvelope(context, request);
    filteredCandidates = await this.applyPolicyPhase(context, envelope, filteredCandidates, options);
    const enhanced = await this.applyEnhancerPhase(envelope, request, options);
    if (capability === 'language') {
      if (!getShortCircuit(context)) {
        filteredCandidates = eligibleLanguageMembers(
          filteredCandidates,
          (enhanced.request ?? request) as LanguageRequest | undefined,
          stream,
          trace,
        );
      }
      filteredCandidates = this.applyPassthroughPhase(context, filteredCandidates, enhanced.semanticMutation);
    }

    // Keep the permitted targets independent of a dispatcher's mutable candidate array.
    let checkMember: PreparedDispatch<TRequest>['checkMember'];
    if (capability === 'language') {
      const targets = filteredCandidates.map(({ provider, modelId }) => ({
        provider,
        modelId: modelId ?? requiredModel,
      }));
      checkMember = (provider, model) => {
        if (!targets.some((t) => t.provider === provider && (!t.modelId || t.modelId === model))) {
          throw new SynaxError('Dispatcher selected an ineligible member', 'no_eligible_member', 400);
        }
      };
    }
    context.logger.scope(capability).info(`Dispatching group ${groupId} using: ${dispatcherRef}`);
    return {
      context,
      filteredCandidates,
      checkMember,
      dispatcher,
      request: enhanced.request,
      shortCircuit: getShortCircuit<TRequest>(context),
    };
  }

  private selectDispatcher(groupId: string, group: GroupConfig): DispatcherSelection {
    const dispatcherRef = group.use ?? (this.deps.dispatchers.has('default') ? 'default' : undefined);
    if (!dispatcherRef) throw new Error(`No dispatcher configured for group ${groupId}`);
    const dispatcher = this.deps.dispatchers.get(dispatcherRef);
    if (!dispatcher) throw new Error(`Dispatcher not found: ${dispatcherRef} for group ${groupId}`);
    return { dispatcherRef, dispatcher };
  }

  private createDispatchContext<TRequest>({
    requestId,
    groupId,
    modelId,
    capability,
    requiredModel,
    dispatcherRef,
    options,
  }: {
    requestId: string;
    groupId: string;
    modelId: string;
    capability: CapabilityType;
    requiredModel?: string;
    dispatcherRef: string;
    options?: GatewayPipelineOptions<TRequest>;
  }): ActiveDispatcherContext {
    return {
      requestId,
      groupId,
      requestedModel: modelId,
      capability,
      requiredModel,
      caller: options?.caller ?? this.deps.caller ?? { source: 'unknown' },
      passthroughMode: options?.passthroughMode ?? this.deps.passthroughMode ?? 'never',
      executionMode: 'normalized',
      endpointProtocol: options?.endpointProtocol ?? this.deps.endpointProtocol,
      dispatcher: dispatcherRef,
      state: {},
      logger: this.deps.logger,
      resourceLeases: [...(this.deps.resourceLeases ?? []), ...(options?.resourceLeases ?? [])],
      emit: (event) => this.record(options?.validation ? { ...event, validation: true } : event, options?.recorders),
    };
  }

  private createRequestEnvelope<TRequest>(
    context: ActiveDispatcherContext,
    request: TRequest | undefined,
  ): GatewayRequestEnvelope<TRequest> {
    return {
      requestId: context.requestId,
      requestedModel: context.requestedModel,
      groupId: context.groupId,
      requiredModel: context.requiredModel,
      capability: context.capability,
      endpointProtocol: context.endpointProtocol,
      caller: context.caller,
      request,
      state: context.state,
    };
  }

  private filterRequiredModelCandidates(
    groupId: string,
    candidates: GroupMember[],
    requiredModel: string | undefined,
    requiredMember: GroupMember['member'],
  ): GroupMember[] {
    if (!requiredModel) return candidates;
    const filtered = requiredMember
      ? candidates.filter((member) => member.member === requiredMember)
      : candidates.filter((member) => member.config && memberMatches(member.config, requiredModel));
    if (filtered.length === 0) throw new Error(`No providers in group ${groupId} support model: ${requiredModel}`);
    return filtered;
  }

  private async applyPolicyPhase<TRequest>(
    context: DispatcherContext,
    envelope: GatewayRequestEnvelope<TRequest>,
    candidates: GroupMember[],
    options?: GatewayPipelineOptions<TRequest>,
  ): Promise<GroupMember[]> {
    let filteredCandidates = candidates;
    for (const policy of [...(this.deps.policies ?? []), ...(options?.policies ?? [])]) {
      const decision = await policy(envelope, filteredCandidates);
      if (!decision) continue;
      if (
        ['kind', 'reason', 'policyId', 'scope', 'retryAfterMs', 'resetAt', 'limit', 'used', 'remaining', 'limits'].some(
          (field) => field in decision,
        )
      ) {
        throw new Error('Unsupported flat policy fields; use rejection: { kind, reason, ... }');
      }
      if (decision.rejection) {
        const rejection = { ...decision.rejection, requestId: context.requestId };
        rememberRequestRejection(context, rejection);
        throw new GatewayRejectionError(rejection);
      }
      if (decision.candidates) filteredCandidates = decision.candidates;
      if (decision.passthroughMode) context.passthroughMode = decision.passthroughMode;
      if (decision.shortCircuit) rememberShortCircuit(context, decision.shortCircuit);
      Object.assign(context.state, decision.annotations ?? {});
    }
    if (filteredCandidates.length === 0) {
      const rejection: GatewayRejection = {
        kind: 'capacity_exceeded',
        reason: `No candidates remain after policy for group: ${context.groupId}`,
        scope: `group:${context.groupId}`,
        requestId: context.requestId,
      };
      rememberRequestRejection(context, rejection);
      throw new GatewayRejectionError(rejection);
    }
    return filteredCandidates;
  }

  private async applyEnhancerPhase<TRequest>(
    envelope: GatewayRequestEnvelope<TRequest>,
    request: TRequest | undefined,
    options?: GatewayPipelineOptions<TRequest>,
  ): Promise<EnhancerPhaseResult<TRequest>> {
    let semanticMutation = false;
    let preparedRequest = request;
    for (const enhancer of [...(this.deps.enhancers ?? []), ...(options?.enhancers ?? [])]) {
      const result = await enhancer({ ...envelope, request: preparedRequest });
      if (!result) continue;
      if ('request' in result) {
        const previousRequest = preparedRequest;
        preparedRequest = result.request as TRequest | undefined;
        if (!Object.is(previousRequest, preparedRequest)) semanticMutation = true;
      }
      semanticMutation = semanticMutation || Boolean(result.semanticMutation);
      Object.assign(envelope.state, result.annotations ?? {});
    }
    return { request: preparedRequest, semanticMutation };
  }

  private applyPassthroughPhase(
    context: DispatcherContext,
    candidates: GroupMember[],
    semanticMutation: boolean,
  ): GroupMember[] {
    const passthrough = this.planPassthroughForCandidates(context, context.capability, candidates, semanticMutation);
    if (passthrough.executionMode === 'passthrough' && passthrough.candidates.length === 0) {
      throw new Error(`Passthrough required but unavailable: ${passthrough.reason}`);
    }
    context.executionMode = passthrough.executionMode;
    context.state.semanticMutation = semanticMutation;
    if (passthrough.reason) context.state.passthroughReason = passthrough.reason;
    if (passthrough.passthroughCandidateKeys?.length) {
      context.state.passthroughCandidateKeys = passthrough.passthroughCandidateKeys;
    }
    return passthrough.candidates;
  }

  private buildCandidates(group: GroupConfig, providers: Map<string, Provider>, logger: Logger): GroupMember[] {
    const candidates: GroupMember[] = [];
    for (const m of group.members) {
      const provider = providers.get(m.provider);
      if (!provider) {
        logger.warn(`Provider not found: ${m.provider}, skipping`);
        continue;
      }
      candidates.push({
        providerId: m.provider,
        provider,
        id: m.id ?? getMemberPublicId(m),
        alias: m.alias,
        modelId: m.model ?? m.default,
        options: m.options,
        config: m,
        member: m,
      });
    }
    return candidates;
  }

  private async recordRequestStart<TRequest>(
    requestId: string,
    timestamp: number,
    modelId: string,
    capability: CapabilityType,
    options?: GatewayPipelineOptions<TRequest>,
  ): Promise<void> {
    await this.record(
      {
        type: 'request:start',
        ...(options?.validation ? { validation: true } : {}),
        requestId,
        timestamp,
        requestedModel: modelId,
        capability,
        endpointProtocol: options?.endpointProtocol ?? this.deps.endpointProtocol,
        passthroughMode: options?.passthroughMode ?? this.deps.passthroughMode ?? 'never',
        caller: options?.caller ?? this.deps.caller ?? { source: 'unknown' },
      },
      options?.recorders,
    );
  }

  private async recordRequestEnd<TRequest>({
    trace,
    requestId,
    startedAt,
    modelId,
    capability,
    options,
    context,
    status,
    terminalState,
    rejection,
    includeFirstTokenMs = false,
  }: RequestEndOptions<TRequest>): Promise<void> {
    const timestamp = Date.now();
    const event: Parameters<Recorder>[0] = {
      type: 'request:end',
      ...(options?.validation ? { validation: true } : {}),
      trace,
      requestId: context?.requestId ?? requestId,
      timestamp,
      durationMs: timestamp - startedAt,
      status,
      terminalState,
      // Recorder diagnostics do not serialize private exceptions, even when regex redaction would miss them.
      errorCategory: status === 'failure' ? 'ExecutionError' : undefined,
      errorMessage: status === 'failure' ? 'Request execution failed' : undefined,
      groupId: context?.groupId,
      requestedModel: context?.requestedModel ?? modelId,
      capability,
      dispatcher: context?.dispatcher,
      executionMode: context?.executionMode,
      passthroughMode: context?.passthroughMode ?? options?.passthroughMode ?? this.deps.passthroughMode ?? 'never',
      caller: context?.caller ?? options?.caller ?? this.deps.caller ?? { source: 'unknown' },
      resolvedProvider: context?.state.requestResolvedProvider,
      resolvedModel: context?.state.requestResolvedModel,
      rawUsage: getRequestRawUsage(context),
      standardUsage: getRequestStandardUsage(context),
      usageQuality: getRequestUsageQuality(context),
      providerDurationMs: getRequestProviderDurationMs(context),
      finishReason: getRequestFinishReason(context),
      rejection: rejection ?? getRequestRejection(context),
      resultSource: getShortCircuitSource(context),
      metadata: context ? requestMetadataFromState(context) : undefined,
    };
    if (includeFirstTokenMs) event.firstTokenMs = getRequestFirstTokenMs(context);
    await this.record(event, options?.recorders);
  }

  private planPassthroughForCandidates(
    context: DispatcherContext,
    capability: CapabilityType,
    candidates: GroupMember[],
    semanticMutation: boolean,
  ): PassthroughPlan {
    if (context.passthroughMode === 'never') {
      return { executionMode: 'normalized', candidates };
    }

    const passthroughCandidates: GroupMember[] = [];
    let firstReason: string | undefined;
    for (const candidate of candidates) {
      const providerProtocol = this.providerProtocolFor(candidate, capability, context.endpointProtocol);
      const candidatePassthrough = this.evaluateCandidatePassthrough(context, candidate, capability, semanticMutation);
      if (candidatePassthrough.decision === 'passthrough') {
        passthroughCandidates.push(candidate);
      } else if (!firstReason) {
        firstReason =
          candidatePassthrough.reason ?? `provider protocol ${providerProtocol ?? 'unknown'} is not compatible`;
      }
    }

    if (context.passthroughMode === 'require') {
      if (passthroughCandidates.length === 0) {
        throw new Error(`Passthrough required but unavailable: ${firstReason ?? 'no compatible candidates'}`);
      }
      return {
        executionMode: 'passthrough',
        candidates: passthroughCandidates,
        passthroughCandidateKeys: passthroughCandidates.map((candidate) => candidatePassthroughKey(candidate)),
      };
    }

    if (passthroughCandidates.length === 0) {
      return { executionMode: 'normalized', candidates, reason: firstReason };
    }

    return {
      executionMode: passthroughCandidates.length === candidates.length ? 'passthrough' : 'normalized',
      candidates,
      reason: passthroughCandidates.length === candidates.length ? undefined : firstReason,
      passthroughCandidateKeys: passthroughCandidates.map((candidate) => candidatePassthroughKey(candidate)),
    };
  }

  private evaluateCandidatePassthrough(
    context: DispatcherContext,
    candidate: GroupMember,
    capability: CapabilityType,
    semanticMutation: boolean,
  ): PassthroughEvaluation {
    const providerProtocol = this.providerProtocolFor(candidate, capability, context.endpointProtocol);
    const passthroughSupport = providerProtocol
      ? candidate.provider.protocols?.passthrough?.[providerProtocol]
      : undefined;
    return evaluatePassthrough({
      configuredMode: context.passthroughMode,
      endpointProtocol: context.endpointProtocol,
      providerProtocol,
      providerSupportsPassthrough: passthroughSupport,
      semanticMutation,
    });
  }

  private providerProtocolFor(
    candidate: GroupMember,
    capability: CapabilityType,
    endpointProtocol?: ProtocolId,
  ): ProtocolId | undefined {
    const protocols = candidate.provider.protocols?.protocols ?? [];
    if (endpointProtocol) {
      const exact = protocols.find(
        (protocol) => protocol.capability === capability && protocol.id === endpointProtocol,
      );
      if (exact) return exact.id;
    }
    return protocols.find((protocol) => protocol.capability === capability)?.id;
  }

  private async record(event: Parameters<Recorder>[0], extraRecorders: Recorder[] = []): Promise<void> {
    if (!this.deps.recorders?.length && !extraRecorders.length) return;
    let stamped: Parameters<Recorder>[0];
    try {
      stamped = redactSecrets({
        ...event,
        eventId: event.eventId ?? crypto.randomUUID(),
        sequence: event.sequence ?? ++this.eventSequence,
      });
    } catch {
      // Malformed provider metadata must neither escape unscrubbed nor trigger inference retries.
      return;
    }
    for (const recorder of [...(this.deps.recorders ?? []), ...extraRecorders]) {
      try {
        await recorder(stamped);
      } catch {
        try {
          this.deps.logger.scope('recorder').warn(`Recorder failed while handling ${stamped.type}`);
        } catch {
          // Recorder diagnostics are observational too; later recorders and resource cleanup must still run.
        }
      }
    }
  }

  private async acquireLeases(
    context: DispatcherContext,
    scope: ResourceLeaseContext['scope'],
  ): Promise<AcquiredResourceLease[]> {
    return acquireResourceLeases(
      context,
      {
        requestId: context.requestId,
        scope,
        groupId: context.groupId,
        requestedModel: context.requestedModel,
        capability: context.capability,
        caller: context.caller,
        state: context.state,
      },
      (rejection) => rememberRequestRejection(context, rejection),
    );
  }

  private async releaseLeases(
    context: DispatcherContext | undefined,
    leases: AcquiredResourceLease[],
    terminalState: LeaseTerminalState,
    error: unknown,
  ): Promise<void> {
    if (!context) return;
    await releaseResourceLeases(context, leases, terminalState, error);
  }

  private async applyResponseHooks<T>(
    context: DispatcherContext,
    result: T | ShortCircuitResult | GatewayExecutionResult<T>,
    hooks: ResponseHook[] = [],
  ): Promise<T> {
    let executed = unwrapGatewayResult(result);
    rememberExecutionMetadata(context, executed.metadata);
    for (const hook of [...(this.deps.responseHooks ?? []), ...hooks]) {
      const response = await hook({
        requestId: context.requestId,
        groupId: context.groupId,
        requestedModel: context.requestedModel,
        capability: context.capability,
        endpointProtocol: context.endpointProtocol,
        caller: context.caller,
        value: executed.value,
        metadata: executed.metadata,
        executionMode: context.executionMode ?? 'normalized',
        passthroughMode: context.passthroughMode ?? 'never',
        shortCircuitSource: getShortCircuitSource(context),
        state: context.state,
      });
      if (!response) continue;
      if ('value' in response) executed = { ...executed, value: response.value as T };
      if (response.metadata) {
        executed = { ...executed, metadata: response.metadata };
        rememberExecutionMetadata(context, response.metadata);
      }
      if (response.semanticMutation || response.mode === 'mutator') context.state.semanticMutation = true;
      if (response.passthroughDowngrade || response.semanticMutation || response.mode === 'mutator') {
        markPassthroughDowngraded(context);
        if (context.executionMode === 'passthrough') context.executionMode = 'normalized';
      }
      Object.assign(context.state, response.annotations ?? {});
    }
    return executed.value;
  }
}

function getGatewayRejection(error: unknown): GatewayRejection | undefined {
  return error instanceof GatewayRejectionError ? error.rejection : undefined;
}

function getTerminalState(context?: DispatcherContext, error?: unknown): LeaseTerminalState {
  if (!error) return context?.state.requestTerminalState ?? 'success';
  if (error instanceof GatewayRejectionError) return 'rejected';
  if ((error as Error).name === 'TimeoutError') return 'timeout';
  if ((error as Error).name === 'AbortError') return 'cancelled';
  return 'failure';
}

function unwrapGatewayResult<T>(result: T | ShortCircuitResult | GatewayExecutionResult<T>): GatewayExecutionResult<T> {
  if (isShortCircuitResult(result)) {
    return { gatewayExecutionResult: true, value: result.value as T, metadata: result.metadata };
  }
  if (isGatewayExecutionResult(result)) return result;
  return { gatewayExecutionResult: true, value: result };
}

function isGatewayExecutionResult<T>(value: T | GatewayExecutionResult<T>): value is GatewayExecutionResult<T> {
  return Boolean(value && typeof value === 'object' && 'gatewayExecutionResult' in value);
}

function isShortCircuitResult(value: unknown): value is ShortCircuitResult {
  return Boolean(value && typeof value === 'object' && 'source' in value && 'value' in value);
}

function isAsyncIterable<T>(value: T | AsyncIterable<T>): value is AsyncIterable<T> {
  return Boolean(value && typeof value === 'object' && Symbol.asyncIterator in value);
}
