import type { FiniteDecisionClient, FiniteDecisionRequest, FiniteDecisionResult } from '@synax-ai/sdk';

export interface JevDecisionClientOptions {
  enabled?: boolean;
  apiKey?: string;
  model?: string;
  endpoint?: string;
  fetch?: typeof globalThis.fetch;
}

const limit = 64 * 1024;
const encoder = new TextEncoder();
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const probability = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

/** Typesafe systemone choice protocol, not an OpenAI-compatible chat endpoint. No automatic retries or fallback. */
export class JevDecisionClient implements FiniteDecisionClient {
  readonly #enabled: boolean;
  readonly #key: string;
  readonly #model: string;
  readonly #endpoint: string;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: JevDecisionClientOptions) {
    this.#enabled = options.enabled !== false;
    this.#key = options.apiKey?.trim() ?? '';
    if (this.#enabled && (!this.#key || /[\r\n]/.test(this.#key))) throw new TypeError('apiKey is required');
    this.#model = options.model ?? 'jev-1.13.0';
    if (!this.#model.trim()) throw new TypeError('model is required');
    let endpoint: URL;
    try { endpoint = new URL(options.endpoint ?? 'https://api.typesafe.ai/v1/systemone'); }
    catch { throw new TypeError('Invalid decision endpoint'); }
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) throw new TypeError('Invalid decision endpoint');
    this.#endpoint = endpoint.href;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async decide<Choice extends string>(request: FiniteDecisionRequest<Choice>): Promise<FiniteDecisionResult<Choice>> {
    if (!this.#enabled) return { status: 'unavailable', reason: 'disabled' };
    const timeoutMs = request.timeoutMs ?? 2_500;
    const threshold = request.minimumConfidence ?? 0.8;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new TypeError('Invalid timeoutMs');
    if (!probability(threshold)) throw new TypeError('Invalid minimumConfidence');
    if (typeof request.question !== 'string' || !request.question.trim() || request.question.length > 4_096) throw new TypeError('Invalid question');
    if (!Array.isArray(request.candidates) || !request.candidates.length || request.candidates.length > 128 ||
        request.candidates.some(item => !item || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 256 ||
          typeof item.description !== 'string' || !item.description.trim() || item.description.length > 4_096) ||
        new Set(request.candidates.map(item => item.id)).size !== request.candidates.length) throw new TypeError('Invalid candidates');
    const ids = new Set(request.candidates.map(item => item.id));
    let body: string;
    try { body = JSON.stringify({ model: this.#model, state: request.state, questions: {
      selection: { type: 'choice', instructions: { question: request.question }, criteria: Object.fromEntries(request.candidates.map(item => [item.id, item.description])) },
    } }); }
    catch { throw new TypeError('Decision state must be JSON'); }
    if (encoder.encode(body).length > limit) throw new TypeError('Decision request exceeds size limit');
    if (body.includes(this.#key)) throw new TypeError('Decision state must not contain its credential');
    if (request.signal?.aborted) return { status: 'unavailable', reason: 'cancelled' };

    const deadline = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let rejectOnAbort: () => void = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = () => reject(new Error('Decision interrupted'));
      signal.addEventListener('abort', rejectOnAbort, { once: true });
    });
    try {
      const execution = (async (): Promise<FiniteDecisionResult<Choice>> => {
        const response = await this.#fetch(this.#endpoint, { method: 'POST', redirect: 'error', signal,
          headers: { authorization: `Bearer ${this.#key}`, 'content-type': 'application/json' }, body });
        // Noncooperative transports can resolve after cancellation. Release their body without interpreting it.
        if (signal.aborted || !response.ok || !response.body) {
          void response.body?.cancel().catch(() => {});
          return { status: 'unavailable', reason: 'provider_error' };
        }
        reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > limit) return { status: 'unavailable', reason: 'invalid_result' };
          chunks.push(chunk.value);
        }
        const payload = new Uint8Array(bytes);
        let offset = 0;
        for (const chunk of chunks) { payload.set(chunk, offset); offset += chunk.byteLength; }
        let value: unknown;
        try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)); }
        catch { return { status: 'unavailable', reason: 'invalid_result' }; }
        if (!record(value) || value.model !== this.#model || !record(value.answers) || !record(value.answers.selection)) {
          return { status: 'unavailable', reason: 'invalid_result' };
        }
        const answer = value.answers.selection;
        if (answer.type !== 'choice' || typeof answer.choice !== 'string' || !ids.has(answer.choice as Choice) ||
            !probability(answer.confidence) || !record(answer.probabilities)) return { status: 'unavailable', reason: 'invalid_result' };
        const probabilities = Object.entries(answer.probabilities);
        if (!probabilities.length || probabilities.some(([id, p]) => !ids.has(id as Choice) || !probability(p))) return { status: 'unavailable', reason: 'invalid_result' };
        const values = probabilities.map(([, p]) => p as number);
        if (answer.probabilities[answer.choice] !== Math.max(...values) || Math.abs(values.reduce((a, b) => a + b, 0) - 1) > 0.02) {
          return { status: 'unavailable', reason: 'invalid_result' };
        }
        if (answer.confidence < threshold) return { status: 'unavailable', reason: 'low_confidence' };
        const usage = record(value.usage) && Number.isSafeInteger(value.usage.input_tokens) && (value.usage.input_tokens as number) >= 0 &&
          Number.isSafeInteger(value.usage.output_tokens) && (value.usage.output_tokens as number) >= 0
          ? { inputTokens: value.usage.input_tokens as number, outputTokens: value.usage.output_tokens as number } : undefined;
        return { status: 'selected', choice: answer.choice as Choice, confidence: answer.confidence,
          probabilities: Object.fromEntries(probabilities) as Partial<Record<Choice, number>>, model: this.#model, ...(usage ? { usage } : {}) };
      })();
      return await Promise.race([execution, interrupted]);
    } catch {
      return { status: 'unavailable', reason: signal.aborted ? request.signal?.aborted ? 'cancelled' : 'timeout' : 'provider_error' };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', rejectOnAbort);
      void reader?.cancel().catch(() => {});
    }
  }
}
