import type {
  DispatcherContext,
  EventDataQuality,
  GatewayExecutionMetadata,
  GatewayRejection,
  GroupMember,
  ShortCircuitResult,
  ShortCircuitSource,
  StandardUsage,
} from '@synax-ai/sdk';

export function rememberExecutionMetadata(
  context: DispatcherContext | undefined,
  metadata: GatewayExecutionMetadata | undefined,
): void {
  if (!context || !metadata) return;
  context.state.lastExecutionMetadata = metadata;
  rememberRequestUsage(context, metadata);
}

export function consumeExecutionMetadata(context: DispatcherContext): GatewayExecutionMetadata | undefined {
  const metadata = context.state.lastExecutionMetadata;
  delete context.state.lastExecutionMetadata;
  return metadata;
}

export function rememberRequestUsage(
  context: DispatcherContext,
  metadata: GatewayExecutionMetadata | undefined,
): void {
  if (!metadata) return;
  if (metadata.rawUsage !== undefined) context.state.requestRawUsage = metadata.rawUsage;
  if (metadata.standardUsage) context.state.requestStandardUsage = metadata.standardUsage;
  if (metadata.dataQuality) context.state.requestUsageQuality = metadata.dataQuality;
  if (metadata.firstTokenMs !== undefined) context.state.firstTokenMs = metadata.firstTokenMs;
  if (metadata.providerDurationMs !== undefined) context.state.providerDurationMs = metadata.providerDurationMs;
  if (metadata.finishReason !== undefined) context.state.finishReason = metadata.finishReason;
}

export function rememberResolvedCandidate(context: DispatcherContext, member: GroupMember, model: string): void {
  context.state.requestResolvedProvider = member.providerId;
  context.state.requestResolvedModel = model;
}

export function rememberRequestRejection(
  context: DispatcherContext | undefined,
  rejection: GatewayRejection | undefined,
): void {
  if (context && rejection) context.state.requestRejection = rejection;
}

export function rememberShortCircuit(context: DispatcherContext, shortCircuit: ShortCircuitResult): void {
  context.state.shortCircuit = shortCircuit;
  context.state.shortCircuitSource = shortCircuit.source;
  rememberExecutionMetadata(context, shortCircuit.metadata);
}

export function getShortCircuit<T>(context: DispatcherContext): ShortCircuitResult<T> | undefined {
  return context.state.shortCircuit as ShortCircuitResult<T> | undefined;
}

export function getRequestRejection(context: DispatcherContext | undefined): GatewayRejection | undefined {
  return context?.state.requestRejection;
}

export function getRequestRawUsage(context: DispatcherContext | undefined): GatewayExecutionMetadata['rawUsage'] {
  return context?.state.requestRawUsage;
}

export function getRequestStandardUsage(context: DispatcherContext | undefined): StandardUsage | undefined {
  return context?.state.requestStandardUsage;
}

export function getRequestUsageQuality(context: DispatcherContext | undefined): EventDataQuality | undefined {
  return context?.state.requestUsageQuality;
}

export function getRequestFirstTokenMs(context: DispatcherContext | undefined): number | undefined {
  return context?.state.firstTokenMs;
}

export function getRequestProviderDurationMs(context: DispatcherContext | undefined): number | undefined {
  return context?.state.providerDurationMs;
}

export function getRequestFinishReason(context: DispatcherContext | undefined): string | undefined {
  return context?.state.finishReason;
}

export function getShortCircuitSource(context: DispatcherContext | undefined): ShortCircuitSource | undefined {
  return context?.state.shortCircuitSource;
}

export function markPassthroughDowngraded(context: DispatcherContext): void {
  context.state.passthroughDowngraded = true;
}

export function metadataFromState(context: DispatcherContext): GatewayExecutionMetadata | undefined {
  const metadata: GatewayExecutionMetadata = {};
  if (context.state.requestRawUsage !== undefined) metadata.rawUsage = context.state.requestRawUsage;
  if (context.state.requestStandardUsage) metadata.standardUsage = context.state.requestStandardUsage;
  if (context.state.requestUsageQuality) metadata.dataQuality = context.state.requestUsageQuality;
  if (context.state.firstTokenMs !== undefined) metadata.firstTokenMs = context.state.firstTokenMs;
  if (context.state.providerDurationMs !== undefined) metadata.providerDurationMs = context.state.providerDurationMs;
  if (context.state.finishReason !== undefined) metadata.finishReason = context.state.finishReason;
  return Object.keys(metadata).length ? metadata : undefined;
}

export function requestMetadataFromState(context: DispatcherContext): Record<string, unknown> | undefined {
  const metadata: Record<string, unknown> = {};
  if (context.state.passthroughDowngraded) metadata.passthroughDowngraded = true;
  if (context.state.shortCircuitSource) metadata.resultSource = context.state.shortCircuitSource;
  return Object.keys(metadata).length ? metadata : undefined;
}
