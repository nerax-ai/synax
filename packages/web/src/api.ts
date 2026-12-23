import {
  HttpPluginAdminClient,
  type LanguageModel,
  type PluginAdminAction,
  type PluginAdminResult,
  type PluginAdminSubscription,
} from '@synax-ai/sdk';
import type { JsonObject } from '@nerax-ai/plugin';

export interface SynaxWebClientOptions {
  baseUrl?: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface Coverage {
  oldestAvailableAt: number | null;
  newestAvailableAt: number | null;
  droppedCount: number;
  isPartial: boolean;
}

export interface CheckInput {
  group: string;
  provider: string;
  model: string;
  revision: string;
  kind: 'configuration' | 'connection' | 'basic' | 'stream' | 'tools' | 'structured';
  confirmed: boolean;
}
export interface CheckResult {
  status: string;
  requestId?: string;
}
export interface CostQuery {
  traffic?: 'all' | 'business' | 'validation';
  requestId?: string;
  group?: string;
  by?: 'request' | 'group' | 'model' | 'provider' | 'hour';
  from?: number;
  to?: number;
}
interface Quantities {
  input: number | null;
  output: number | null;
  regular: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  estimatedUsd: number | null;
  reportedUsd: number | null;
}
export interface CostReport {
  by: NonNullable<CostQuery['by']>;
  coverage: Coverage;
  rows: Array<
    Quantities & {
      key: string;
      requests: number;
      calls: number;
      partial: boolean;
      lines?: Array<
        Quantities & {
          provider?: string;
          model?: string;
          status: string;
          quality: string;
          basis: string;
          rate?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
        }
      >;
    }
  >;
}
interface DiagnosticMetrics {
  finishReason?: string;
  providerDurationMs?: number;
  usage?: {
    input?: number;
    output?: number;
    total?: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
  };
}
export interface DiagnosticQuery {
  output?: 'tools';
  requestId?: string;
  group?: string;
  limit?: number;
  before?: number;
}
export interface Diagnostics {
  observedAt: number;
  groups: string[];
  coverage: Coverage;
  next?: number;
  requests: Array<
    DiagnosticMetrics & {
      protocol?: string;
      stream?: boolean;
      dispatcher?: string;
      executionMode?: string;
      toolCalls?: { count: number; names: string[] };
      validation: boolean;
      id: string;
      group: string;
      requested: string;
      model?: string;
      provider?: string;
      at: number;
      status: string;
      durationMs?: number;
      firstTokenMs?: number;
      attempts: number | null;
      fallbacks: number | null;
      incomplete: boolean;
      steps?: Array<
        DiagnosticMetrics & {
          provider: string;
          model: string;
          at: number;
          kind: string;
          reason: string;
          firstTokenMs?: number;
          durationMs?: number;
        }
      >;
    }
  >;
  members: Array<{
    revision: string;
    group: string;
    provider: string;
    model: string;
    state: string;
    failures: number;
    until?: number;
    lastSuccessAt?: number;
    lastFailureAt?: number;
    lastFailure?: string;
  }>;
}
export class ServerError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RuntimeStatusResponse {
  runtime?: StatusSnapshot;
  providers?: StatusSnapshot[];
  groups?: StatusSnapshot[];
  dispatchers?: StatusSnapshot[];
}

export interface StatusSnapshot {
  id: string;
  kind: string;
  lifecycle: string;
  operation: string;
  health: string;
  config: string;
  display: string;
  reason?: string;
  updatedAt?: number;
}

export interface OperationEvent {
  timestamp: number;
  operationId?: string;
  type: string;
  operation?: {
    entityKind: string;
    entityId: string;
    step: string;
    phase: string;
    result?: string;
  };
  log?: {
    level: string;
    message: string;
  };
}

export interface OperationsResponse {
  events: OperationEvent[];
  nextCursor?: string;
  coverage: Coverage;
}

export interface OperationCancelResponse {
  operationId: string;
  result:
    | 'accepted'
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'timeout'
    | 'partial'
    | 'unsupported'
    | 'not_found'
    | string;
}

export interface ModelSnapshot {
  revision: string;
  models: LanguageModel[];
}
export interface ProviderConfigView {
  models?: LanguageModel[];
  id: string;
  use: string;
  name?: string;
  options?: JsonObject;
}

export interface GroupConfigView {
  id: string;
  name?: string;
  members: Array<{ provider: string; model?: string; default?: string; id?: string; alias?: string }>;
}

export interface EndpointConfigView {
  use: string;
  basePath?: string;
  options?: JsonObject;
}

export interface AnalyticsSummaryResponse {
  requestCount: number;
  rpm: number;
  currentConcurrency: number;
  tokenTotal: number;
  tpm: number;
  successRate: number;
  failureRate: number;
  firstTokenLatency?: LatencySummary;
  responseLatency?: LatencySummary;
  providerLatency?: LatencySummary;
  usageQuality?: Record<string, number>;
  coverage: Coverage;
}

export interface LatencySummary {
  count: number;
  averageMs: number | null;
  minMs: number | null;
  maxMs: number | null;
}

export class SynaxWebClient {
  private readonly baseUrl: string;
  private readonly authToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly pluginAdmin: HttpPluginAdminClient;

  constructor(options: SynaxWebClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
    this.authToken = options.authToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.pluginAdmin = new HttpPluginAdminClient({
      baseUrl: this.baseUrl,
      authToken: this.authToken,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      transport: 'web',
    });
  }

  checkMember(input: CheckInput, signal?: AbortSignal): Promise<CheckResult> {
    return this.request('/api/checks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal,
    });
  }

  getCosts(query: CostQuery = {}): Promise<CostReport> {
    return this.get('/api/costs?' + parameters(query));
  }

  getDiagnostics(query: DiagnosticQuery = {}): Promise<Diagnostics> {
    return this.get('/api/diagnostics?' + parameters(query));
  }

  getRuntimeStatus(): Promise<RuntimeStatusResponse> {
    return this.get('/api/runtime/status');
  }

  getOperations(query: { cursor?: string; limit?: number } = {}): Promise<OperationsResponse> {
    const params = new URLSearchParams();
    if (query.cursor) params.set('cursor', query.cursor);
    if (query.limit) params.set('limit', String(query.limit));
    return this.get(`/api/operations?${params}`);
  }

  cancelOperation(operationId: string): Promise<OperationCancelResponse> {
    return this.send(`/api/operations/${encodeURIComponent(operationId)}/cancel`, 'POST');
  }

  async getAnalyticsSummary(
    query: { from?: number; to?: number; groupBy?: string } = {},
  ): Promise<AnalyticsSummaryResponse> {
    const params = new URLSearchParams();
    if (query.from !== undefined) params.set('from', String(query.from));
    if (query.to !== undefined) params.set('to', String(query.to));
    if (query.groupBy) params.set('groupBy', query.groupBy);
    const summary = await this.get<AnalyticsSummaryResponse & { currentConcurrency?: number }>(
      `/api/analytics/summary?${params}`,
    );
    return {
      ...summary,
      currentConcurrency: summary.currentConcurrency ?? 0,
    };
  }

  readProviderModels(id: string): Promise<ModelSnapshot> {
    return this.get(`/api/providers/${encodeURIComponent(id)}/models`);
  }
  discoverProviderModels(id: string, signal?: AbortSignal): Promise<LanguageModel[]> {
    return this.request(`/api/providers/${encodeURIComponent(id)}/discover-models`, { method: 'POST', signal });
  }
  saveProviderModels(id: string, snapshot: ModelSnapshot): Promise<ModelSnapshot> {
    return this.send(`/api/providers/${encodeURIComponent(id)}/models`, 'PUT', snapshot);
  }

  getProviders(): Promise<ProviderConfigView[]> {
    return this.get('/api/providers');
  }

  createProvider(config: ProviderConfigView): Promise<unknown> {
    return this.send('/api/providers', 'POST', config);
  }

  deleteProvider(id: string): Promise<unknown> {
    return this.send(`/api/providers/${encodeURIComponent(id)}`, 'DELETE');
  }

  getGroups(): Promise<GroupConfigView[]> {
    return this.get('/api/groups');
  }

  createGroup(config: GroupConfigView): Promise<unknown> {
    return this.send('/api/groups', 'POST', config);
  }

  deleteGroup(id: string): Promise<unknown> {
    return this.send(`/api/groups/${encodeURIComponent(id)}`, 'DELETE');
  }

  getEndpoints(): Promise<EndpointConfigView[]> {
    return this.get('/api/endpoints');
  }

  createEndpoint(config: EndpointConfigView): Promise<unknown> {
    return this.send('/api/endpoints', 'POST', config);
  }

  deleteEndpoint(use: string): Promise<unknown> {
    return this.send(`/api/endpoints/${encodeURIComponent(use)}`, 'DELETE');
  }

  pluginAction(action: PluginAdminAction): Promise<PluginAdminResult> {
    return this.pluginAdmin.execute(action);
  }

  async getPluginSnapshot() {
    const result = await this.pluginAction({ type: 'snapshot.get' });
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    return result.data;
  }

  async getPluginDescriptors(contributionType?: string) {
    const result = await this.pluginAction({ type: 'descriptor.list', contributionType });
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    return result.data;
  }

  subscribePluginEvents(input: { afterCursor?: number; capacity?: number } = {}): Promise<PluginAdminSubscription> {
    return this.pluginAdmin.subscribe(input);
  }

  private async get<T>(path: string): Promise<T> {
    return this.request<T>(path);
  }

  private async send<T>(path: string, method: string, body?: unknown): Promise<T> {
    return this.request<T>(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    });
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (this.authToken) headers.set('authorization', `Bearer ${this.authToken}`);
    const timeoutMs = Number.isFinite(this.timeoutMs) && this.timeoutMs > 0 ? this.timeoutMs : 30_000;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers,
        signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal,
      });
      const json = await readJson(response);
      if (!response.ok)
        throw new ServerError(response.status, json?.error ?? `Synax server returned ${response.status}`);
      if (!json?.success) throw new Error(json?.error ?? 'Synax server request failed');
      return json.data as T;
    } catch (error) {
      if (init.signal?.aborted) throw error;
      if ((error as Error).name === 'AbortError')
        throw new Error(`Synax server request timed out after ${timeoutMs}ms`);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}

async function readJson(response: Response): Promise<any> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function parameters(query: object) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
  return params;
}
