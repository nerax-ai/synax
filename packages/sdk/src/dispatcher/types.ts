import type { JsonObject } from '@nerax-ai/plugin';
import type { Provider } from '../provider';
import type { GroupMemberConfig } from '../group';
import type { Logger, CapabilityType } from '../common';
import type {
  CallerIdentity,
  EventDataQuality,
  EventTerminalState,
  ExecutionMode,
  DispatchTrace,
  GatewayEvent,
  GatewayExecutionMetadata,
  GatewayRejection,
  PassthroughMode,
  ProtocolId,
  Recorder,
  ResourceLeaseHook,
  ShortCircuitResult,
  ShortCircuitSource,
  StandardUsage,
} from '../gateway';

export interface GatewayExecutionState {
  lastExecutionMetadata?: GatewayExecutionMetadata;
  requestRawUsage?: GatewayExecutionMetadata['rawUsage'];
  requestStandardUsage?: StandardUsage;
  requestUsageQuality?: EventDataQuality;
  requestResolvedProvider?: string;
  requestResolvedModel?: string;
  requestRejection?: GatewayRejection;
  requestTerminalState?: EventTerminalState;
  firstTokenMs?: number;
  providerDurationMs?: number;
  finishReason?: string;
  semanticMutation?: boolean;
  passthroughReason?: string;
  passthroughCandidateKeys?: string[];
  passthroughDowngraded?: boolean;
  shortCircuit?: ShortCircuitResult<unknown>;
  shortCircuitSource?: ShortCircuitSource;
}

export interface DispatcherContext {
  trace?: DispatchTrace;
  /** Execution timestamp of this attempt, populated by the built-in language client. */
  invokedAt?: number;
  /** Caller cancellation applies to the whole dispatch, not just one candidate. */
  abortSignal?: AbortSignal;
  /** Unique request ID */
  requestId: string;
  /** Requested group ID */
  groupId?: string;
  /** Original model string from the caller */
  requestedModel?: string;
  /** Implemented capability being invoked */
  capability: CapabilityType;
  /** Required model (if specified in group/model format) */
  requiredModel?: string;
  endpointProtocol?: ProtocolId;
  caller?: CallerIdentity;
  dispatcher?: string;
  passthroughMode?: PassthroughMode;
  executionMode?: ExecutionMode;
  /** Request-level shared state for dispatcher use */
  state: GatewayExecutionState & Record<string, unknown>;
  logger: Logger;
  resourceLeases?: ResourceLeaseHook[];
  record?: Recorder;
  emit?: (event: GatewayEvent) => void | Promise<void>;
}

/** Runtime group member with resolved Provider instance */
export interface GroupMember {
  /** Provider instance ID */
  providerId: string;
  provider: Provider;
  /** Stable public member ID used by group/model precision routing */
  id?: string;
  /** Explicit public alias used by group/model precision routing */
  alias?: string;
  /** Specific model this member is limited to */
  modelId?: string;
  /** Original group member config for identity and metadata checks */
  config?: GroupMemberConfig;
  /** Alias for original group member config */
  member?: GroupMemberConfig;
  options?: JsonObject;
}

export type ExecuteCallback<T = unknown> = (
  provider: Provider,
  model: string,
  request?: unknown,
  context?: DispatcherContext,
) => Promise<T>;
export type StreamExecuteCallback<T = unknown> = (
  provider: Provider,
  model: string,
  request?: unknown,
  context?: DispatcherContext,
) => AsyncGenerator<T, void, unknown>;

/**
 * Dispatcher - Execution Strategy
 * Controls HOW to call candidate providers (failover, race, round-robin, etc.)
 */
export interface Dispatcher {
  readonly name: string;
  dispatch<T>(context: DispatcherContext, candidates: GroupMember[], execute: ExecuteCallback<T>): Promise<T>;
  dispatchStream<T>(
    context: DispatcherContext,
    candidates: GroupMember[],
    execute: StreamExecuteCallback<T>,
  ): AsyncGenerator<T, void, unknown>;
}
