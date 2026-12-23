import type {
  DecisionCapability,
  DecisionFailure,
  DecisionRequest,
  DecisionResult,
  GroupConfig,
  SingleDecision,
} from '@synax-ai/sdk';
import { AllCandidatesFailedError } from '@synax-ai/sdk';
import type { DispatcherRunner } from '../dispatcher-runner';
import { memberMatches } from '../model-resolver';

function threshold(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError('Invalid minimumConfidence');
  }
  return value;
}

const failed = (reason: DecisionFailure['reason']): DecisionFailure => ({ status: 'unavailable', reason });

class DecisionError extends Error {
  readonly retryable: boolean;
  constructor(readonly reason: DecisionFailure['reason']) {
    super(reason);
    this.retryable = reason === 'service_unavailable';
  }
}

export class DecisionClient implements DecisionCapability {
  constructor(
    private runner: DispatcherRunner,
    private group: (id: string) => GroupConfig | undefined,
  ) {}

  askBoolean({ instructions, ...rest }: SingleDecision<'boolean'>) {
    return this.askBatch({ ...rest, questions: { answer: { type: 'boolean', instructions } } });
  }

  askChoice({ instructions, criteria, ...rest }: SingleDecision<'choice'>) {
    return this.askBatch({ ...rest, questions: { answer: { type: 'choice', instructions, criteria } } });
  }

  askScore({ instructions, criteria, ...rest }: SingleDecision<'score'>) {
    return this.askBatch({ ...rest, questions: { answer: { type: 'score', instructions, criteria } } });
  }

  async askBatch(request: DecisionRequest): Promise<DecisionResult> {
    const { model, signal, timeoutMs = 2500 } = request;
    if (signal?.aborted) return failed('cancelled');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
      throw new TypeError('Invalid timeoutMs');
    const [groupId, ...parts] = model.split('/');
    const group = this.group(groupId);
    const primary = parts.length ? group?.members.find((m) => memberMatches(m, parts.join('/'))) : group?.members[0];
    if (!primary) return failed('service_unavailable');
    const minimum = Math.max(
      threshold(group?.options?.minimumConfidence ?? 0.8),
      threshold(request.minimumConfidence ?? 0),
    );
    if (
      request.allowedFallbacks !== undefined &&
      (!Array.isArray(request.allowedFallbacks) ||
        request.allowedFallbacks.some((id) => typeof id !== 'string' || !id.trim()))
    )
      throw new TypeError('Invalid allowedFallbacks');
    const fallback = new Set(request.allowedFallbacks);
    // Candidate filtering or a skipped attempt is not a service failure. Consume
    // permission before awaiting I/O so even a parallel dispatcher cannot race it.
    let permitted: ReadonlySet<string> = new Set([primary.provider]);
    const stopped = new Set<string>();
    const deadline = new AbortController();
    const abortSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const cancelled = () => failed(signal?.aborted ? 'cancelled' : 'timeout');
    let stop!: () => void;
    const interrupted = new Promise<DecisionFailure>((resolve) => {
      stop = () => resolve(cancelled());
      abortSignal.addEventListener('abort', stop, { once: true });
    });
    try {
      // Pin the requested primary before policy/availability filtering: a missing local
      // provider must not implicitly turn a paid fallback into the primary.
      const input = { ...structuredClone({ state: request.state, questions: request.questions }), abortSignal };
      const call = this.runner.dispatch<DecisionResult, typeof input>(
        model,
        'decision',
        async (provider, selected, prepared) => {
          abortSignal.throwIfAborted();
          if (!provider.decision || !prepared || !permitted.has(provider.id)) {
            throw new DecisionError('provider_error');
          }
          permitted = stopped;
          const { state, questions } = prepared as typeof input;
          let result;
          try {
            result = await provider.decision.askBatch({ state, questions, model: selected, signal: abortSignal });
          } catch {
            throw new DecisionError('provider_error');
          }
          if (result?.status === 'unavailable') {
            if (result.reason === 'service_unavailable') permitted = fallback;
            throw new DecisionError(result.reason);
          }
          if (
            result?.status !== 'answered' ||
            !result.answers ||
            !Object.keys(questions).length ||
            Object.keys(result.answers).length !== Object.keys(questions).length
          ) {
            throw new DecisionError('invalid_result');
          }
          for (const [key, question] of Object.entries(questions)) {
            const answer = result.answers[key];
            if (!Object.hasOwn(result.answers, key) || answer?.type !== question.type)
              throw new DecisionError('invalid_result');
            const certainty =
              answer.type === 'boolean' ? answer.probabilities?.[String(answer.value)] : answer.confidence;
            if (
              !Number.isFinite(certainty) ||
              certainty < 0 ||
              certainty > 1 ||
              (answer.confidence !== undefined &&
                (!Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1))
            )
              throw new DecisionError('invalid_result');
            if (certainty < minimum || (answer.confidence !== undefined && answer.confidence < minimum))
              throw new DecisionError('low_confidence');
          }
          return { ...result, provider: provider.id };
        },
        input,
        {
          policies: [
            (_envelope, members) => ({
              candidates: members.filter(
                (m) => m.provider.decision && (m.member === primary || fallback.has(m.providerId)),
              ),
            }),
          ],
        },
      );
      return await Promise.race([call, interrupted]);
    } catch (error) {
      if (abortSignal.aborted) return cancelled();
      if (error instanceof DecisionError) return failed(error.reason);
      return failed(error instanceof AllCandidatesFailedError ? 'service_unavailable' : 'provider_error');
    } finally {
      clearTimeout(timer);
      abortSignal.removeEventListener('abort', stop);
    }
  }
}
