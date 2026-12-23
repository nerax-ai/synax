import { GatewayRejectionError, type MemberObservation, type MemberFailure, type Provider } from '@synax-ai/sdk';

interface State {
  lastSuccessAt?: number;
  lastFailureAt?: number;
  lastFailure?: MemberFailure;
  failed?: boolean;
  failures: number;
  until: number;
  probing: boolean;
}

function statusOf(e: Error & { statusCode?: number; status?: number }) {
  return e.statusCode ?? e.status ?? Number(/^Upstream request failed with status (\d{3})$/.exec(e.message)?.[1]);
}

export function failureKind(error: unknown): MemberFailure {
  if (!(error instanceof Error)) return 'other';
  if (error instanceof GatewayRejectionError) return 'rejected';
  const status = statusOf(error);
  if (status === 429) return 'rate_limit';
  if (status === 504 || error.name === 'TimeoutError') return 'timeout';
  if (status >= 500) return 'upstream';
  if (status >= 400) return 'rejected';
  return failureDelay(error) === 0 ? 'network' : 'other';
}

function failureDelay(error: unknown): number | undefined {
  if (!(error instanceof Error) || error instanceof GatewayRejectionError || error.name === 'AbortError') return;
  const e = error as Error & {
    status?: number;
    statusCode?: number;
    code?: string;
    retryable?: boolean;
    retryAfterMs?: number;
  };
  if (e.retryable === false) return;
  // Older official transports expose only this exact status message.
  const status = statusOf(e);
  if (status === 429)
    return typeof e.retryAfterMs === 'number' && Number.isFinite(e.retryAfterMs) && e.retryAfterMs >= 0
      ? Math.min(300_000, Math.max(1, e.retryAfterMs))
      : 30_000;
  if (status) return [502, 503, 504].includes(status) ? 0 : undefined;
  const code = e.code ?? (e.cause as { code?: string } | undefined)?.code;
  if (
    e.name === 'TimeoutError' ||
    [
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
    ].includes(code ?? '')
  )
    return 0;
}

/** Provider identity changes with the endpoint/credentials. No secrets, timers or background probes. */
export class MemberHealth {
  private readonly providers = new WeakMap<Provider, Map<string, State>>();

  constructor(private readonly now: () => number) {}

  /** Never acquires a probe or allocates state. Cooldown expiry is not proof of recovery. */
  snapshot(provider: Provider, model: string): MemberObservation {
    const current = this.providers.get(provider)?.get(model);
    if (!current) return { state: 'unobserved', failures: 0 };
    const { failures, until, probing, lastSuccessAt, lastFailureAt, lastFailure, failed } = current;
    const state = probing
      ? 'probing'
      : until > this.now()
        ? 'cooling'
        : until
          ? 'ready'
          : failed
            ? 'failed'
            : lastSuccessAt === undefined
              ? 'unobserved'
              : 'healthy';
    return { state, failures, until: until || undefined, lastSuccessAt, lastFailureAt, lastFailure };
  }

  begin(provider: Provider, model: string) {
    let states = this.providers.get(provider);
    if (!states) this.providers.set(provider, (states = new Map()));
    let state = states.get(model);
    if (state?.probing || (state && state.until > this.now())) return;
    if (!state) {
      if (states.size >= 512) states.delete(states.keys().next().value!);
      states.set(model, (state = { failures: 0, until: 0, probing: false }));
    }
    const probe = state.until > 0;
    state.probing = probe;
    return (success: boolean, error?: unknown) => {
      // Discard completions of stale, in-flight attempts once another attempt opened the circuit.
      if (states.get(model) !== state || (!probe && state.until)) return;
      state.probing = false;
      if (success) {
        // A recovered member starts a new generation, independent of old pending calls.
        const recovered = probe ? { ...state, until: 0 } : state;
        recovered.lastSuccessAt = this.now();
        recovered.failed = false;
        recovered.failures = 0;
        if (probe) states.set(model, recovered);
        return;
      }
      if (!(error instanceof Error) || error.name === 'AbortError' || error instanceof GatewayRejectionError) return;
      state.failed = true;
      state.lastFailure = failureKind(error);
      state.lastFailureAt = this.now();
      const delay = failureDelay(error);
      if (delay === undefined) return;
      state.failures++;
      if (delay || probe || state.failures >= 3) state.until = this.now() + (delay || 30_000);
    };
  }
}
