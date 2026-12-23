import type {
  PluginAdminAction,
  PluginAdminEventDelivery,
  PluginAdminResult,
  PluginAdminSubscription,
} from './plugin-admin';
import { decodePluginAdminAction, decodePluginAdminResult, pluginAdminResultAction } from './plugin-admin-codec';
import { normalizePluginAdminError } from './plugin-admin';

export interface HttpPluginAdminClientOptions {
  baseUrl: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  transport?: 'http' | 'agent' | 'web' | 'cli';
}

export class HttpPluginAdminClient {
  readonly #baseUrl: string;
  readonly #authToken?: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #transport: NonNullable<HttpPluginAdminClientOptions['transport']>;

  constructor(options: HttpPluginAdminClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/$/, '');
    this.#authToken = options.authToken;
    this.#fetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#transport = options.transport ?? 'http';
  }

  async execute(action: PluginAdminAction): Promise<PluginAdminResult> {
    let input: PluginAdminAction;
    try {
      input = decodePluginAdminAction(action);
    } catch (error) {
      return { ok: false, action: pluginAdminResultAction(action), error: normalizePluginAdminError(error) };
    }
    const response = await this.#request('/api/plugins/actions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }, true, true);
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new Error('Invalid PluginAdminResult JSON response', { cause: error });
    }
    return decodePluginAdminResult(payload);
  }

  async subscribe(
    input: { afterCursor?: number; capacity?: number },
  ): Promise<PluginAdminSubscription> {
    const params = new URLSearchParams();
    if (input.afterCursor !== undefined) params.set('afterCursor', String(input.afterCursor));
    if (input.capacity !== undefined) params.set('capacity', String(input.capacity));
    const controller = new AbortController();
    const response = await this.#request(`/api/plugins/events?${params}`, { signal: controller.signal }, false);
    if (!response.body) throw new Error('Plugin event response has no body');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let closed = false;
    const iterator: PluginAdminSubscription = {
      next: async () => {
        while (!closed) {
          const boundary = buffer.indexOf('\n\n');
          if (boundary >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = frame
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n');
            if (data) return { done: false, value: JSON.parse(data) as PluginAdminEventDelivery };
          }
          const chunk = await reader.read();
          if (chunk.done) {
            closed = true;
            return { done: true, value: undefined };
          }
          buffer += decoder.decode(chunk.value, { stream: true }).replaceAll('\r\n', '\n');
        }
        return { done: true, value: undefined };
      },
      return: async () => {
        if (!closed) {
          closed = true;
          controller.abort();
          await reader.cancel().catch(() => undefined);
        }
        return { done: true, value: undefined };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    return iterator;
  }

  async #request(path: string, init: RequestInit, bounded = true, allowErrorResponse = false): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('x-synax-plugin-client', this.#transport);
    if (this.#authToken) headers.set('authorization', `Bearer ${this.#authToken}`);
    const timeoutController = new AbortController();
    const timeout = bounded
      ? setTimeout(() => timeoutController.abort(new Error('Plugin administration request timed out')), this.#timeoutMs)
      : undefined;
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeoutController.signal])
      : timeoutController.signal;
    try {
      const response = await this.#fetch(`${this.#baseUrl}${path}`, { ...init, headers, signal });
      if (!response.ok && !allowErrorResponse) {
        const body = await response.text();
        throw new Error(body || `Plugin administration transport failed: ${response.status}`);
      }
      return response;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}
