import {
  GatewayRejectionError,
  type AcquiredResourceLease,
  type DispatcherContext,
  type EventTerminalState,
  type GatewayEvent,
  type GatewayRejection,
  type ResourceLeaseContext,
} from '@synax-ai/sdk';

type TerminalState = EventTerminalState | 'rejected';
type LeaseHost = Pick<
  DispatcherContext,
  | 'requestId'
  | 'groupId'
  | 'requestedModel'
  | 'capability'
  | 'caller'
  | 'dispatcher'
  | 'executionMode'
  | 'passthroughMode'
  | 'logger'
  | 'emit'
  | 'abortSignal'
  | 'resourceLeases'
>;

/** Only the ownership algorithm is shared. Callers choose scope, context and lifetime. */
export async function acquireResourceLeases(
  host: LeaseHost,
  context: ResourceLeaseContext,
  onRejection?: (rejection: GatewayRejection) => void,
): Promise<AcquiredResourceLease[]> {
  const acquired: AcquiredResourceLease[] = [];
  try {
    for (const hook of host.resourceLeases ?? []) {
      host.abortSignal?.throwIfAborted();
      const decision = await hook(context);
      if (!decision) continue;
      // Own the resource before any observation or asynchronous wait can fail.
      if (decision.lease) {
        acquired.push({
          id: decision.lease.id,
          metadata: decision.lease.metadata,
          scope: decision.lease.scope ?? context.scope,
          release: decision.lease.release?.bind(decision.lease),
          finalize: decision.lease.finalize?.bind(decision.lease),
        });
      }
      await host.emit?.(
        leaseEvent(
          host,
          context,
          {
            scope: context.scope,
            phase: 'acquire',
            leaseId: decision.lease?.id,
            result: decision.kind,
          },
          decision.metadata,
        ),
      );
      if (decision.kind === 'reject' || (decision.kind === 'wait' && !decision.lease)) {
        const rejection: GatewayRejection = {
          ...decision.rejection,
          kind: decision.rejection?.kind ?? 'capacity_exceeded',
          reason:
            decision.rejection?.reason ??
            `${context.scope} resource lease ${decision.kind === 'reject' ? 'rejected' : 'wait did not acquire a lease'}`,
          requestId: decision.rejection?.requestId ?? context.requestId,
          scope:
            decision.rejection?.scope ??
            (context.scope === 'attempt' ? `provider:${context.resolvedProvider}` : context.scope),
          retryAfterMs: decision.rejection?.retryAfterMs ?? decision.retryAfterMs,
          metadata: decision.rejection?.metadata ?? decision.metadata,
        };
        onRejection?.(rejection);
        throw new GatewayRejectionError(rejection);
      }
      if (decision.kind === 'wait' && decision.retryAfterMs && decision.retryAfterMs > 0) {
        await waitForLease(decision.retryAfterMs, host.abortSignal);
      }
    }
    host.abortSignal?.throwIfAborted();
    return acquired;
  } catch (error) {
    const name = error instanceof Error ? error.name : undefined;
    const state =
      error instanceof GatewayRejectionError
        ? 'rejected'
        : host.abortSignal?.aborted || name === 'AbortError'
          ? 'cancelled'
          : name === 'TimeoutError'
            ? 'timeout'
            : 'failure';
    await releaseResourceLeases(host, acquired, state, error, context);
    throw error;
  }
}

export async function releaseResourceLeases(
  host: LeaseHost,
  leases: AcquiredResourceLease[],
  terminalState: TerminalState,
  error?: unknown,
  context?: ResourceLeaseContext,
): Promise<void> {
  // Drain ownership before invoking user callbacks; a repeated cleanup cannot double-release.
  for (const lease of leases.splice(0).reverse()) {
    for (const phase of ['release', 'finalize'] as const) {
      try {
        if (phase === 'release') await lease.release?.(terminalState);
        else {
          if (!lease.finalize) continue;
          await lease.finalize({ terminalState, error });
        }
        await host.emit?.(
          leaseEvent(
            host,
            context,
            {
              scope: lease.scope ?? context?.scope ?? 'request',
              phase,
              leaseId: lease.id,
              result: phase === 'release' ? 'released' : 'finalized',
            },
            lease.metadata,
          ),
        );
      } catch {
        try {
          host.logger.scope('lease').warn(`Resource lease ${phase} failed`);
        } catch {
          // Diagnostics must not interrupt finalize or cleanup of the remaining owned resources.
        }
      }
    }
  }
}

function leaseEvent(
  host: LeaseHost,
  context: ResourceLeaseContext | undefined,
  lease: NonNullable<GatewayEvent['lease']>,
  metadata?: Record<string, unknown>,
): GatewayEvent {
  return {
    type: 'lease',
    timestamp: Date.now(),
    requestId: host.requestId,
    groupId: host.groupId,
    requestedModel: host.requestedModel,
    capability: host.capability,
    caller: host.caller,
    dispatcher: host.dispatcher,
    executionMode: host.executionMode,
    passthroughMode: host.passthroughMode,
    attemptId: context?.attemptId,
    attemptIndex: context?.attemptIndex,
    resolvedProvider: context?.resolvedProvider,
    resolvedModel: context?.resolvedModel,
    lease,
    metadata,
  };
}

function waitForLease(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
