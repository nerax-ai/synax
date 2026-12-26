import type { AnyModel, LanguageTokenUsage, ProviderMetadata } from '../protocol';
import type { CapabilityType, Logger } from '../common';
import type { GroupMember } from '../dispatcher';
import type { Provider } from '../provider';

export type ProtocolId =
  | 'synax.language'
  | 'openai.chat-completions'
  | 'openai.responses'
  | 'anthropic.messages'
  | (string & {});

export type PassthroughMode = 'never' | 'auto' | 'require';
export type ExecutionMode = 'normalized' | 'passthrough';
export type PassthroughDecision = ExecutionMode | 'failed';

export type CallerIdentitySource = 'unknown' | 'host_asserted' | 'server_authenticated' | 'application_authenticated';
export type EventDataQuality = 'exact' | 'mapped' | 'estimated' | 'unknown' | 'disputed' | 'incomplete';
export type EventTerminalState =
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'timeout'
  | 'partial'
  | 'subscription_lost'
  | 'rejected';
export type OperationResult =
  | 'pending'
  | 'running'
  | 'accepted'
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'timeout'
  | 'partial'
  | 'unsupported';
export type OperationLogLevel = 'debug' | 'info' | 'warn' | 'error';
export type PluginDataCategory =
  | 'request_metadata'
  | 'response_metadata'
  | 'usage'
  | 'timing'
  | 'stream_milestones'
  | 'prompt_body'
  | 'headers'
  | 'secrets';

export interface CallerIdentity {
  id?: string;
  source: CallerIdentitySource;
  tenantId?: string;
  keyId?: string;
  metadata?: Record<string, unknown>;
}

export interface GatewayAccessRule {
  callerIds?: string[];
  callerSources?: CallerIdentitySource[];
  allowUnknown?: boolean;
}

export interface GatewayGroupAuthorizationRule extends GatewayAccessRule {
  models?: Record<string, GatewayAccessRule>;
}

export interface GatewayAuthorizationConfig {
  groups?: Record<string, GatewayGroupAuthorizationRule>;
}

export interface ProtocolDescriptor {
  id: ProtocolId;
  capability?: CapabilityType;
}

export interface PassthroughObserverSupport {
  status?: boolean;
  timing?: boolean;
  metadata?: boolean;
  rawUsage?: boolean;
  normalizedUsage?: boolean;
  streamMilestones?: boolean;
}

export interface PassthroughSupport {
  request?: boolean;
  response?: boolean;
  observers?: PassthroughObserverSupport;
}

export interface SecretRef {
  source: 'env' | 'secret_source' | 'inline';
  name?: string;
  value?: string;
  metadata?: Record<string, unknown>;
}

export interface PluginDeclarationMetadata {
  pluginId?: string;
  pluginVersion?: string;
  capabilities?: CapabilityType[];
  dataCategories?: PluginDataCategory[];
}

export interface GatewayRequestEnvelope<TRequest = unknown> {
  requestId: string;
  requestedModel: string;
  groupId: string;
  requiredModel?: string;
  capability: CapabilityType;
  endpointProtocol?: ProtocolId;
  caller?: CallerIdentity;
  request: TRequest | undefined;
  state: Record<string, unknown>;
}

export type GatewayRejectionKind = 'deny' | 'throttle' | 'quota_exceeded' | 'capacity_exceeded';
export type ResourceLeaseScope = 'request' | 'attempt' | 'stream';
export type ResourceLeaseDecisionKind = 'allow' | 'wait' | 'reject';
export type ShortCircuitSource = 'cache' | 'maintenance' | 'mock' | 'fallback' | (string & {});
export type ResponseHookMode = 'observer' | 'mutator';

export interface GatewayLimitSnapshot {
  limit?: number;
  used?: number;
  remaining?: number;
  window?: 'second' | 'minute' | 'hour' | '5h' | 'day' | 'week' | 'month' | (string & {});
  resetAt?: number;
  retryAfterMs?: number;
}

export interface GatewayRejection {
  kind: GatewayRejectionKind;
  reason: string;
  requestId?: string;
  policyId?: string;
  scope?: string;
  retryAfterMs?: number;
  resetAt?: number;
  limit?: number;
  used?: number;
  remaining?: number;
  limits?: GatewayLimitSnapshot[];
  metadata?: Record<string, unknown>;
}

// A plugin snapshot has its own SDK copy. Do not infer policy rejections
// from an upstream error's name, status code or other wire fields.
const rejectionBrand = Symbol.for('@synax-ai/sdk/GatewayRejectionError/v1');

export class GatewayRejectionError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    if (super[Symbol.hasInstance](value)) return true;
    return this === GatewayRejectionError && value instanceof Error &&
      Object.getOwnPropertyDescriptor(value, rejectionBrand)?.value === true;
  }

  readonly name = 'GatewayRejectionError';

  constructor(public readonly rejection: GatewayRejection) {
    super(rejection.reason);
    Object.defineProperty(this, rejectionBrand, { value: true });
  }
}

export function gatewayRejectionStatusCode(kind: GatewayRejectionKind): number {
  switch (kind) {
    case 'deny':
      return 403;
    case 'throttle':
    case 'quota_exceeded':
      return 429;
    case 'capacity_exceeded':
      return 503;
  }
}

export function gatewayRejectionRetryable(kind: GatewayRejectionKind): boolean {
  switch (kind) {
    case 'deny':
    case 'quota_exceeded':
      return false;
    case 'throttle':
    case 'capacity_exceeded':
      return true;
  }
}

export function gatewayRejectionTerminalState(_rejection: GatewayRejection): EventTerminalState {
  return 'rejected';
}

export interface ShortCircuitResult<T = unknown> {
  value: T;
  source: ShortCircuitSource;
  metadata?: GatewayExecutionMetadata;
  annotations?: Record<string, unknown>;
}

export interface PolicyDecision {
  candidates?: GroupMember[];
  passthroughMode?: PassthroughMode;
  annotations?: Record<string, unknown>;
  rejection?: GatewayRejection;
  shortCircuit?: ShortCircuitResult;
}

export type PolicyHook<TRequest = unknown> = (
  envelope: GatewayRequestEnvelope<TRequest>,
  candidates: GroupMember[],
) => PolicyDecision | void | Promise<PolicyDecision | void>;

export interface EnhancementResult<TRequest = unknown> {
  request?: TRequest;
  semanticMutation?: boolean;
  annotations?: Record<string, unknown>;
}

export type EnhancerHook<TRequest = unknown> = (
  envelope: GatewayRequestEnvelope<TRequest>,
) => EnhancementResult<TRequest> | void | Promise<EnhancementResult<TRequest> | void>;

export interface ResourceLeaseContext {
  requestId: string;
  scope: ResourceLeaseScope;
  groupId?: string;
  requestedModel?: string;
  resolvedProvider?: string;
  resolvedModel?: string;
  capability?: CapabilityType;
  caller?: CallerIdentity;
  attemptId?: string;
  attemptIndex?: number;
  metadata?: Record<string, unknown>;
  state: Record<string, unknown>;
}

export interface AcquiredResourceLease {
  id?: string;
  scope?: ResourceLeaseScope;
  metadata?: Record<string, unknown>;
  release?(reason?: EventTerminalState | 'rejected'): void | Promise<void>;
  finalize?(result: { terminalState: EventTerminalState | 'rejected'; error?: unknown }): void | Promise<void>;
}

export interface ResourceLeaseDecision {
  kind: ResourceLeaseDecisionKind;
  /** Required when kind is allow or wait. A wait decision without a lease is treated as capacity rejection. */
  lease?: AcquiredResourceLease;
  retryAfterMs?: number;
  rejection?: GatewayRejection;
  metadata?: Record<string, unknown>;
}

export type ResourceLeaseHook = (
  context: ResourceLeaseContext,
) => ResourceLeaseDecision | void | Promise<ResourceLeaseDecision | void>;

export interface ResponseHookContext<T = unknown> {
  requestId: string;
  groupId?: string;
  requestedModel?: string;
  capability?: CapabilityType;
  endpointProtocol?: ProtocolId;
  caller?: CallerIdentity;
  value: T;
  metadata?: GatewayExecutionMetadata;
  executionMode: ExecutionMode;
  passthroughMode: PassthroughMode;
  shortCircuitSource?: ShortCircuitSource;
  state: Record<string, unknown>;
}

export interface ResponseHookResult<T = unknown> {
  value?: T;
  metadata?: GatewayExecutionMetadata;
  mode?: ResponseHookMode;
  semanticMutation?: boolean;
  passthroughDowngrade?: boolean;
  annotations?: Record<string, unknown>;
}

export type ResponseHook<T = unknown> = (
  context: ResponseHookContext<T>,
) => ResponseHookResult<T> | void | Promise<ResponseHookResult<T> | void>;

export type EntityLifecycle = 'created' | 'running' | 'stopped' | 'failed' | 'destroyed';
export type OperationPhase =
  | 'idle'
  | 'loading'
  | 'starting'
  | 'stopping'
  | 'health-checking'
  | 'reconfiguring'
  | 'removing';
export type HealthStatus = 'unknown' | 'healthy' | 'degraded' | 'unhealthy';
export type ConfigStatus = 'current' | 'pending_restart' | 'removed' | 'stale';
export type DisplayStatus =
  | 'created'
  | 'running'
  | 'stopped'
  | 'failed'
  | 'destroyed'
  | 'loading'
  | 'starting'
  | 'stopping'
  | 'health-checking'
  | 'reconfiguring'
  | 'degraded'
  | 'removed'
  | 'pending_restart';

export interface GatewayStatus {
  id: string;
  kind: 'runtime' | 'provider' | 'dispatcher' | 'group' | 'endpoint' | 'enhancer';
  lifecycle: EntityLifecycle;
  operation: OperationPhase;
  health: HealthStatus;
  config: ConfigStatus;
  display: DisplayStatus;
  reason?: string;
  updatedAt: number;
  metadata?: Record<string, unknown>;
}

export type UsageValueSource = 'provider_exact' | 'provider_mapped' | 'derived' | 'estimated' | 'unknown' | 'disputed';

export interface UsageField<T = number | null> {
  value: T;
  source: UsageValueSource;
  confidence?: 'exact' | 'high' | 'medium' | 'low' | 'unknown';
  mappingVersion?: string;
  estimator?: {
    id: string;
    tokenizerRevision?: string;
    modelRevision?: string;
  };
  disputed?: {
    providerValue?: number | null;
    estimatorValue?: number | null;
    threshold?: number;
    reason?: string;
  };
}

export interface StandardUsage {
  /** Explicit USD amount reported by the upstream for this call. Never an estimate. */
  reportedUsd?: number;
  inputTokens?: {
    total?: UsageField;
    noCache?: UsageField;
    cacheRead?: UsageField;
    cacheWrite?: UsageField;
  };
  outputTokens?: {
    total?: UsageField;
    reasoning?: UsageField;
  };
  totalTokens?: UsageField;
}

export interface UsageMappingField {
  rawField: string;
  standardField:
    | 'input.total'
    | 'input.no_cache'
    | 'input.cache_read'
    | 'input.cache_write'
    | 'output.total'
    | 'output.reasoning'
    | 'total';
  source?: UsageValueSource;
  description?: string;
}

export interface UsageMappingVersion {
  id: string;
  fields: UsageMappingField[];
  estimator?: {
    id: string;
    tokenizerRevision?: string;
    modelRevision?: string;
  };
  disputeThreshold?: number;
  missingEstimatorBehavior?: 'unknown' | 'estimated' | 'reject';
}

export interface GatewayExecutionMetadata {
  rawUsage?: LanguageTokenUsage | ProviderMetadata | null;
  standardUsage?: StandardUsage;
  providerMetadata?: ProviderMetadata;
  firstTokenMs?: number;
  providerDurationMs?: number;
  finishReason?: string;
  partial?: boolean;
  dataQuality?: EventDataQuality;
}

export interface GatewayExecutionResult<T> {
  gatewayExecutionResult: true;
  value: T;
  metadata?: GatewayExecutionMetadata;
}

export class ProviderExecutionError extends Error {
  readonly metadata?: GatewayExecutionMetadata;
  readonly category?: string;

  constructor(
    message: string,
    options: { cause?: unknown; metadata?: GatewayExecutionMetadata; category?: string } = {},
  ) {
    super(message);
    this.name = 'ProviderExecutionError';
    this.cause = options.cause;
    this.metadata = options.metadata;
    this.category = options.category;
  }
}

export type GatewayEventType =
  | 'request:start'
  | 'request:end'
  | 'attempt:start'
  | 'attempt:end'
  | 'stream:milestone'
  | 'lease'
  | 'operation'
  | 'operation:log'
  | 'status';

export type MemberSkipReason =
  | 'language'
  | 'streaming'
  | 'tools'
  | 'structured_output'
  | 'reasoning'
  | 'temperature'
  | 'modality'
  | 'output_limit'
  | 'context_limit'
  | 'cooldown'
  | 'probing'
  | 'missing_model';
export type MemberFailure = 'rate_limit' | 'upstream' | 'timeout' | 'network' | 'rejected' | 'other';
export interface MemberObservation {
  state: 'unobserved' | 'healthy' | 'failed' | 'cooling' | 'ready' | 'probing' | 'unavailable';
  failures: number;
  until?: number;
  lastSuccessAt?: number;
  lastFailureAt?: number;
  lastFailure?: MemberFailure;
}
export interface DispatchTrace {
  stream?: boolean;
  /** Model-emitted calls, not tool executions. Only bounded identifiers, never arguments or results. */
  toolCalls?: { count: number; names: string[] };
  /** Only members remaining after policy checks. Never includes request/response payloads. */
  skipped: { provider: string; model?: string; reason: MemberSkipReason; timestamp: number }[];
  truncated?: boolean;
  /** Set by dispatchers that report provider invocation at the language adapter boundary. */
  observed?: boolean;
  interruptedAfterOutput?: boolean;
}

export interface GatewayEvent {
  /** Host-initiated validation traffic; never grants additional permissions. */
  validation?: boolean;
  trace?: DispatchTrace;
  /** Invocation of the provider method, not receipt or billing by a remote server. */
  invokedAt?: number;
  failureKind?: MemberFailure;
  type: GatewayEventType;
  eventId?: string;
  sequence?: number;
  requestId?: string;
  attemptId?: string;
  attemptIndex?: number;
  timestamp: number;
  durationMs?: number;
  status?: 'success' | 'failure';
  terminalState?: EventTerminalState;
  rejection?: GatewayRejection;
  resultSource?: ShortCircuitSource;
  lease?: {
    scope: ResourceLeaseScope;
    phase: 'acquire' | 'release' | 'finalize';
    leaseId?: string;
    result?: ResourceLeaseDecisionKind | 'released' | 'finalized';
  };
  errorCategory?: string;
  errorMessage?: string;
  endpoint?: string;
  endpointProtocol?: ProtocolId;
  groupId?: string;
  requestedModel?: string;
  resolvedProvider?: string;
  resolvedModel?: string;
  capability?: CapabilityType;
  dispatcher?: string;
  executionMode?: ExecutionMode;
  passthroughMode?: PassthroughMode;
  caller?: CallerIdentity;
  rawUsage?: LanguageTokenUsage | ProviderMetadata | null;
  standardUsage?: StandardUsage;
  usageQuality?: EventDataQuality;
  firstTokenMs?: number;
  providerDurationMs?: number;
  finishReason?: string;
  operationId?: string;
  operation?: {
    entityKind: GatewayStatus['kind'] | 'config' | 'plugin';
    entityId: string;
    step: string;
    phase: OperationPhase | 'pending' | 'retrying' | 'cancelled' | 'timeout' | 'partial' | 'subscription-lost';
    result?: OperationResult;
    retryOf?: string;
    cancelSupported?: boolean;
  };
  log?: {
    level: OperationLogLevel;
    message: string;
  };
  statusSnapshot?: GatewayStatus;
  metadata?: Record<string, unknown>;
}

export type Recorder = (event: GatewayEvent) => void | Promise<void>;

export interface GatewayPipelineOptions<TRequest = unknown> {
  /** Host-initiated validation traffic; never grants additional permissions. */
  validation?: boolean;
  requestId?: string;
  policies?: PolicyHook<TRequest>[];
  enhancers?: EnhancerHook<TRequest>[];
  resourceLeases?: ResourceLeaseHook[];
  responseHooks?: ResponseHook[];
  recorders?: Recorder[];
  caller?: CallerIdentity;
  endpointProtocol?: ProtocolId;
  passthroughMode?: PassthroughMode;
}

export interface ModelCatalogEntry {
  id: string;
  name: string;
  kind: 'group' | 'model';
  groupId: string;
  modelId?: string;
  providerId?: string;
  capability?: CapabilityType;
  model?: AnyModel;
  health: HealthStatus;
  available: boolean;
  metadata?: Record<string, unknown>;
}

export interface PassthroughEvaluationInput {
  configuredMode?: PassthroughMode;
  endpointProtocol?: ProtocolId;
  providerProtocol?: ProtocolId;
  providerSupportsPassthrough?: PassthroughSupport;
  semanticMutation?: boolean;
}

export interface PassthroughEvaluation {
  configuredMode: PassthroughMode;
  decision: PassthroughDecision;
  executionMode: ExecutionMode;
  reason?: string;
}

export interface GatewayExecutionContext {
  requestId: string;
  groupId: string;
  requestedModel: string;
  requiredModel?: string;
  dispatcher: string;
  caller: CallerIdentity;
  passthroughMode: PassthroughMode;
  executionMode: ExecutionMode;
  semanticMutation: boolean;
  logger: Logger;
}

export interface ProviderProtocolCapabilities {
  protocols?: ProtocolDescriptor[];
  passthrough?: Record<string, PassthroughSupport>;
  usageMappings?: Record<string, UsageMappingVersion>;
  declaration?: PluginDeclarationMetadata;
}

export interface EndpointProtocolCapabilities {
  protocol?: ProtocolDescriptor;
  passthroughMode?: PassthroughMode;
  passthrough?: PassthroughSupport;
  declaration?: PluginDeclarationMetadata;
}

export type ProviderExecutionTarget = {
  provider: Provider;
  providerId: string;
  modelId: string;
};

export interface EndpointRequestContext {
  endpointId?: string;
  endpointProtocol?: ProtocolId;
  passthroughMode?: PassthroughMode;
  caller?: CallerIdentity;
  headers?: Record<string, string>;
  rawBody?: unknown;
  metadata?: Record<string, unknown>;
}

export interface GatewayInvocationOptions<TRequest = unknown>
  extends EndpointRequestContext, GatewayPipelineOptions<TRequest> {}

export interface ProtocolPassthroughRequest {
  protocol: ProtocolId;
  body: unknown;
  headers?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

export interface ProtocolPassthroughResponse {
  protocol: ProtocolId;
  body: unknown;
  headers?: Record<string, string>;
  metadata?: GatewayExecutionMetadata;
}

export interface ProtocolPassthroughExecutor {
  execute(request: ProtocolPassthroughRequest): Promise<ProtocolPassthroughResponse>;
  stream?(request: ProtocolPassthroughRequest): AsyncGenerator<ProtocolPassthroughResponse, void, unknown>;
}
