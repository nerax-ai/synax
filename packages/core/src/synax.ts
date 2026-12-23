import { CatalogProvider } from './catalog-provider';
import { getLogger } from '@nerax-ai/logger';
import { isSecretRef, type JsonObject, type JsonValue, type PluginRegistry, type SecretRef } from '@nerax-ai/plugin';
import type {
  AnyModel,
  ApiPlugin,
  CallerIdentity,
  Dispatcher,
  EnhancerHook,
  Endpoint,
  GatewayStatus,
  GroupConfig,
  Logger,
  ModelCatalogEntry,
  PassthroughMode,
  PolicyHook,
  Provider,
  ProviderConfig,
  Recorder,
  ResourceLeaseHook,
  ResponseHook,
} from '@synax-ai/sdk';
import { DecisionClient } from './clients/decision-client';
import { LanguageClient } from './clients/language-client';
import { DefaultDispatcher } from './default-dispatcher';
import { DispatcherRunner } from './dispatcher-runner';
import { listModelCatalog, listModels } from './model-list';
import { validateProviderDeclaration } from './validation';
import { SynaxContributionHost, waitForManagerOperation, type SynaxContributionCandidate } from './plugin-runtime';

export type SynaxRegistry = PluginRegistry;

/** Dispatcher created via plugin factory */
export interface ExtendedDispatcherConfig {
  name: string;
  use: string;
  options?: JsonObject;
}

export interface SynaxConfig {
  logger?: Logger;
  registry?: SynaxRegistry;
  providers: Provider[];
  groups: GroupConfig[];
  dispatchers?: Dispatcher[];
  policies?: PolicyHook[];
  enhancers?: EnhancerHook[];
  resourceLeases?: ResourceLeaseHook[];
  responseHooks?: ResponseHook[];
  recorders?: Recorder[];
  caller?: CallerIdentity;
  passthroughMode?: PassthroughMode;
  /** Disable the built-in language dispatcher’s passive upstream cooldown. */
  memberCooldown?: boolean;
  factoryTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  allowLoopbackEgress?: boolean;
  authorizeContributionConfiguration?(request: SynaxContributionAuthorizationRequest): boolean | Promise<boolean>;
  resolveSecret?(
    ref: SecretRef,
    request: SynaxSecretResolutionRequest,
  ): string | undefined | Promise<string | undefined>;
}

export interface SynaxContributionAuthorizationRequest {
  type: 'provider' | 'dispatcher' | 'endpoint' | 'api';
  canonicalId: string;
  instanceId: string;
  fingerprint: string;
  configuration: JsonObject;
}

export interface SynaxSecretResolutionRequest {
  type: SynaxContributionAuthorizationRequest['type'];
  canonicalId: string;
  instanceId: string;
  field: string;
}

export interface SynaxHostedContribution<TValue> {
  canonicalId: string;
  generation: number;
  signal: AbortSignal;
  value: TValue;
  close(reason?: unknown): Promise<void>;
}

export interface SynaxMutationOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SynaxProviderMutationOptions extends SynaxMutationOptions {
  /** Reject to retain the current Provider. This is host validation, not a Provider factory. */
  validate?(candidate: Provider, signal: AbortSignal): void | Promise<void>;
}

function pendingProviderMutation() {
  let finish!: () => void;
  const settled = new Promise<void>(resolve => { finish = resolve; });
  return { controller: new AbortController(), settled, finish, committed: false };
}

export class Synax {
  private readonly registry?: SynaxRegistry;
  private readonly pluginHost?: SynaxContributionHost;
  private readonly providers: Map<string, Provider> = new Map();
  private readonly groups: Map<string, GroupConfig> = new Map();
  private readonly groupIdIndex: Map<string, string> = new Map();
  private readonly dispatchers: Map<string, Dispatcher> = new Map();
  private readonly dispatcherRunner: DispatcherRunner;
  public readonly logger: Logger;
  private readonly factoryTimeoutMs?: number;
  private readonly allowLoopbackEgress: boolean;
  private readonly authorizeContributionConfiguration?: SynaxConfig['authorizeContributionConfiguration'];
  private readonly resolveSecret?: SynaxConfig['resolveSecret'];
  private readonly statuses: Map<string, GatewayStatus> = new Map();
  private readonly pendingProviders = new Map<string, ReturnType<typeof pendingProviderMutation>>();
  private closed = false;

  private _decision?: DecisionClient;
  private _language?: LanguageClient;

  constructor(config: SynaxConfig) {
    this.logger = config.logger ?? getLogger('synax');
    this.registry = config.registry;
    this.pluginHost = config.registry
      ? new SynaxContributionHost({
          registry: config.registry,
          logger: this.logger,
          cleanupTimeoutMs: config.cleanupTimeoutMs,
        })
      : undefined;
    this.factoryTimeoutMs = config.factoryTimeoutMs;
    this.allowLoopbackEgress = config.allowLoopbackEgress === true;
    this.authorizeContributionConfiguration = config.authorizeContributionConfiguration;
    this.resolveSecret = config.resolveSecret;

    for (const provider of config.providers) {
      validateProviderDeclaration(provider);
      this.providers.set(provider.id, provider);
    }
    for (const group of config.groups) this.setGroupConfig(group);

    this.dispatchers.set('default', new DefaultDispatcher({ cooldown: config.memberCooldown }));
    for (const dispatcher of config.dispatchers ?? []) {
      this.dispatchers.set(dispatcher.name, dispatcher);
    }

    this.dispatcherRunner = new DispatcherRunner({
      providers: this.providers,
      groups: this.groups,
      groupIdIndex: this.groupIdIndex,
      dispatchers: this.dispatchers,
      logger: this.logger,
      policies: config.policies,
      enhancers: config.enhancers,
      resourceLeases: config.resourceLeases,
      responseHooks: config.responseHooks,
      recorders: config.recorders,
      caller: config.caller,
      passthroughMode: config.passthroughMode,
    });
    this.setRuntimeStatus('running');
  }

  async addProvider(config: Provider | ProviderConfig, options: SynaxProviderMutationOptions = {}): Promise<void> {
    if (this.providers.has(config.id)) {
      throw new Error(`Provider already exists: ${config.id}`);
    }
    return this.setProvider(config, options);
  }

  async updateProvider(config: Provider | ProviderConfig, options: SynaxProviderMutationOptions = {}): Promise<void> {
    return this.setProvider(config, options);
  }

  private async setProvider(config: Provider | ProviderConfig, options: SynaxProviderMutationOptions): Promise<void> {
    throwIfAborted(options.signal);
    if (this.closed) throw new Error('Synax is closed');
    validateProviderDeclaration(config);
    const previous = this.pendingProviders.get(config.id);
    const pending = pendingProviderMutation();
    this.pendingProviders.set(config.id, pending);
    // A committed Provider stays usable while its predecessor finishes cleanup.
    if (previous && !previous.committed) previous.controller.abort(new Error('Provider update superseded'));
    const signal = options.signal
      ? AbortSignal.any([options.signal, pending.controller.signal])
      : pending.controller.signal;
    try {
      if (previous) await previous.settled;
      throwIfAborted(signal);
      await this.pluginHost?.retryCleanup(`provider:${config.id}`);
      throwIfAborted(signal);
      await this.prepareProvider(config, options, signal, pending);
    } catch (error) {
      pending.controller.abort(error);
      throw error;
    } finally {
      if (this.pendingProviders.get(config.id) === pending) this.pendingProviders.delete(config.id);
      pending.finish();
    }
  }

  private async prepareProvider(
    config: Provider | ProviderConfig,
    options: SynaxProviderMutationOptions,
    signal: AbortSignal,
    pending: ReturnType<typeof pendingProviderMutation>,
  ): Promise<void> {
    const assertCurrent = (candidateSignal = signal) => {
      throwIfAborted(candidateSignal);
      if (this.closed || this.pendingProviders.get(config.id) !== pending)
        throw new Error('Provider update is no longer current');
    };
    const validate = async (provider: Provider, candidateSignal = signal) => {
      assertCurrent(candidateSignal);
      if (options.validate) {
        const timeoutMs = options.timeoutMs ?? this.factoryTimeoutMs ?? 10_000;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
          throw new Error('Provider validation timeoutMs must be positive');
        await waitForManagerOperation(
          Promise.resolve().then(() => {
            assertCurrent(candidateSignal);
            return options.validate!(provider, candidateSignal);
          }),
          timeoutMs,
          `Provider validation ${config.id}`,
          candidateSignal,
        );
      }
    };
    if ('use' in config) {
      const merged = config.proxy ? { proxy: config.proxy, ...config.options } : (config.options ?? {});
      const host = this.requirePluginHost();
      const contributionOptions = await this.prepareContributionOptions(
        'provider',
        config.use,
        config.id,
        merged as JsonObject,
      );
      const candidate = await host.createCandidate('provider', config.use, config.id, contributionOptions, {
        timeoutMs: options.timeoutMs ?? this.factoryTimeoutMs,
        signal,
      });
      try {
        validateProviderDeclaration(candidate.value);
        if (candidate.value.id !== config.id) {
          throw new Error(`Provider factory returned id ${candidate.value.id}; expected ${config.id}`);
        }
        await validate(candidate.value, candidate.scope.signal);
        // No await between this ownership check and publication.
        assertCurrent(candidate.scope.signal);
      } catch (error) {
        await host.discard(`provider:${config.id}`, candidate.scope, error);
        throw error;
      }
      pending.committed = true;
      const published = new CatalogProvider(candidate.value, config.models);
      this.providers.set(config.id, published);
      candidate.scope.signal.addEventListener(
        'abort',
        () => {
          if (this.providers.get(config.id) !== published) return;
          this.providers.delete(config.id);
          this.setProviderStatus(config.id, 'stopped', 'stale', 'Plugin contribution generation revoked', 'unknown');
        },
        { once: true },
      );
      const cleanupError = await host.publish(`provider:${config.id}`, candidate);
      if (this.providers.get(config.id) !== published || candidate.scope.signal.aborted) return;
      this.setProviderStatus(
        config.id,
        'running',
        'current',
        cleanupError?.message,
        cleanupError ? 'degraded' : 'healthy',
      );
      return;
    }
    await validate(config);
    assertCurrent();
    pending.committed = true;
    this.providers.set(config.id, config);
    const cleanupError = await this.pluginHost?.withdraw(`provider:${config.id}`, 'Provider replaced by direct value');
    if (this.providers.get(config.id) !== config) return;
    this.setProviderStatus(
      config.id,
      'running',
      'current',
      cleanupError?.message,
      cleanupError ? 'degraded' : 'healthy',
    );
  }

  setProviderModels(id: string, models: NonNullable<ProviderConfig['models']>) {
    const current = this.providers.get(id);
    if (current instanceof CatalogProvider) current.setModels(models);
  }

  getProvider(id: string): Provider | undefined {
    return this.providers.get(id);
  }

  listProviders(): Provider[] {
    return Array.from(this.providers.values());
  }

  addGroup(config: GroupConfig): void {
    this.setGroupConfig(config);
    this.setGroupStatus(config.id, 'running', 'current');
  }

  getGroup(id: string): GroupConfig | undefined {
    const actualId = this.groupIdIndex.get(id.toLowerCase());
    return actualId ? this.groups.get(actualId) : undefined;
  }

  listGroups(): GroupConfig[] {
    return Array.from(this.groups.values());
  }

  async addDispatcher(
    config: Dispatcher | ExtendedDispatcherConfig,
    options: SynaxMutationOptions = {},
  ): Promise<void> {
    if ('use' in config) {
      const host = this.requirePluginHost();
      const contributionOptions = await this.prepareContributionOptions(
        'dispatcher',
        config.use,
        config.name,
        (config.options ?? {}) as JsonObject,
      );
      const candidate = await host.createCandidate('dispatcher', config.use, config.name, contributionOptions, {
        timeoutMs: options.timeoutMs ?? this.factoryTimeoutMs,
        signal: options.signal,
      });
      if (candidate.value.name !== config.name) {
        await candidate.scope.close(new Error('Dispatcher identity mismatch')).catch(() => undefined);
        throw new Error(`Dispatcher factory returned name ${candidate.value.name}; expected ${config.name}`);
      }
      this.dispatchers.set(config.name, candidate.value);
      const cleanupError = await host.publish(`dispatcher:${config.name}`, candidate);
      candidate.scope.signal.addEventListener(
        'abort',
        () => {
          if (this.dispatchers.get(config.name) !== candidate.value) return;
          this.dispatchers.delete(config.name);
          this.setDispatcherStatus(
            config.name,
            'stopped',
            'stale',
            'Plugin contribution generation revoked',
            'unknown',
          );
        },
        { once: true },
      );
      this.setDispatcherStatus(
        config.name,
        'running',
        'current',
        cleanupError?.message,
        cleanupError ? 'degraded' : 'healthy',
      );
      return;
    }
    this.dispatchers.set(config.name, config);
    const cleanupError = await this.pluginHost?.withdraw(
      `dispatcher:${config.name}`,
      'Dispatcher replaced by direct value',
    );
    this.setDispatcherStatus(
      config.name,
      'running',
      'current',
      cleanupError?.message,
      cleanupError ? 'degraded' : 'healthy',
    );
  }

  getDispatcher(name: string): Dispatcher | undefined {
    return this.dispatchers.get(name);
  }

  listModels(): AnyModel[] {
    return listModels(this.groups, this.providers);
  }

  listModelCatalog(): ModelCatalogEntry[] {
    return listModelCatalog(this.groups, this.providers);
  }

  async markProviderRemoved(id: string, reason = 'Provider removed from configuration'): Promise<GatewayStatus> {
    const previous = this.pendingProviders.get(id);
    const pending = pendingProviderMutation();
    this.pendingProviders.set(id, pending);
    previous?.controller.abort(new Error(reason));
    this.providers.delete(id);
    try {
      let cleanupError = await this.pluginHost?.withdraw(`provider:${id}`, reason);
      if (previous) await previous.settled;
      try {
        await this.pluginHost?.retryCleanup(`provider:${id}`);
      } catch (error) {
        cleanupError = error instanceof Error ? error : new Error(String(error));
      }
      return this.setProviderStatus(
        id,
        'stopped',
        'removed',
        cleanupError ? `${reason}; ${cleanupError.message}` : reason,
        cleanupError ? 'degraded' : 'unknown',
      );
    } finally {
      if (this.pendingProviders.get(id) === pending) this.pendingProviders.delete(id);
      pending.finish();
    }
  }

  markProviderFailed(id: string, reason: string): GatewayStatus {
    return this.providers.has(id)
      ? this.setProviderStatus(id, 'running', 'stale', reason, 'degraded')
      : this.setProviderStatus(id, 'failed', 'current', reason, 'unhealthy');
  }

  async retryProviderCleanup(id: string): Promise<void> {
    await this.requirePluginHost().retryCleanup(`provider:${id}`);
    if (this.providers.has(id)) this.setProviderStatus(id, 'running', 'current');
  }

  async retryDispatcherCleanup(name: string): Promise<void> {
    await this.requirePluginHost().retryCleanup(`dispatcher:${name}`);
    if (this.dispatchers.has(name)) this.setDispatcherStatus(name, 'running', 'current');
  }

  createEndpoint(
    reference: string,
    instanceId: string,
    options: JsonObject = {},
    lifecycle: SynaxMutationOptions = {},
  ): Promise<SynaxHostedContribution<Endpoint>> {
    return this.createHostedContribution('endpoint', reference, instanceId, options, lifecycle);
  }

  createApi(
    reference: string,
    instanceId: string,
    options: JsonObject = {},
    lifecycle: SynaxMutationOptions = {},
  ): Promise<SynaxHostedContribution<ApiPlugin>> {
    return this.createHostedContribution('api', reference, instanceId, options, lifecycle);
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending = [...this.pendingProviders.values()];
    for (const entry of pending) entry.controller.abort(new Error('Synax is closed'));
    this.setRuntimeStatus('stopped', 'Synax shutdown in progress');
    try {
      await Promise.all(pending.map((entry) => entry.settled));
      await this.pluginHost?.close();
      this.setRuntimeStatus('stopped');
    } catch (error) {
      this.setRuntimeStatus('failed', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  getHostedContributionGeneration(type: 'provider' | 'dispatcher' | 'endpoint' | 'api', instanceId: string) {
    return this.pluginHost?.activeGeneration(`${type}:${instanceId}`);
  }

  markGroupRemoved(id: string, reason = 'Group removed from configuration'): GatewayStatus {
    const actualId = this.groupIdIndex.get(id.toLowerCase()) ?? id;
    this.groups.delete(actualId);
    this.groupIdIndex.delete(id.toLowerCase());
    return this.setGroupStatus(actualId, 'stopped', 'removed', reason);
  }

  getRuntimeStatus(): GatewayStatus {
    return this.statuses.get('runtime:runtime') ?? this.setRuntimeStatus('running');
  }

  listProviderStatuses(): GatewayStatus[] {
    return this.listStatuses('provider');
  }

  listGroupStatuses(): GatewayStatus[] {
    return this.listStatuses('group');
  }

  listDispatcherStatuses(): GatewayStatus[] {
    return this.listStatuses('dispatcher');
  }

  private setRuntimeStatus(lifecycle: GatewayStatus['lifecycle'], reason?: string): GatewayStatus {
    return this.setStatus({ id: 'runtime', kind: 'runtime', lifecycle, config: 'current', reason });
  }

  private setProviderStatus(
    id: string,
    lifecycle: GatewayStatus['lifecycle'],
    config: GatewayStatus['config'],
    reason?: string,
    health?: GatewayStatus['health'],
  ): GatewayStatus {
    return this.setStatus({ id, kind: 'provider', lifecycle, config, reason, health });
  }

  private setGroupStatus(
    id: string,
    lifecycle: GatewayStatus['lifecycle'],
    config: GatewayStatus['config'],
    reason?: string,
  ): GatewayStatus {
    return this.setStatus({ id, kind: 'group', lifecycle, config, reason });
  }

  private setGroupConfig(config: GroupConfig): void {
    const lower = config.id.toLowerCase();
    const previousId = this.groupIdIndex.get(lower);
    if (previousId && previousId !== config.id) {
      this.groups.delete(previousId);
      this.statuses.delete(`group:${previousId}`);
    }
    this.groups.set(config.id, config);
    this.groupIdIndex.set(lower, config.id);
  }

  private setDispatcherStatus(
    id: string,
    lifecycle: GatewayStatus['lifecycle'],
    config: GatewayStatus['config'],
    reason?: string,
    health?: GatewayStatus['health'],
  ): GatewayStatus {
    return this.setStatus({ id, kind: 'dispatcher', lifecycle, config, reason, health });
  }

  private setStatus(input: {
    id: string;
    kind: GatewayStatus['kind'];
    lifecycle: GatewayStatus['lifecycle'];
    config: GatewayStatus['config'];
    reason?: string;
    health?: GatewayStatus['health'];
  }): GatewayStatus {
    const health =
      input.health ?? (input.lifecycle === 'failed' ? 'unhealthy' : input.config === 'removed' ? 'unknown' : 'healthy');
    const display =
      health === 'degraded'
        ? 'degraded'
        : input.config === 'removed'
          ? 'removed'
          : input.config === 'pending_restart'
            ? 'pending_restart'
            : input.lifecycle;
    const status: GatewayStatus = {
      id: input.id,
      kind: input.kind,
      lifecycle: input.lifecycle,
      operation: 'idle',
      health,
      config: input.config,
      display,
      reason: input.reason,
      updatedAt: Date.now(),
    };
    this.statuses.set(`${input.kind}:${input.id}`, status);
    return status;
  }

  private listStatuses(kind: GatewayStatus['kind']): GatewayStatus[] {
    return Array.from(this.statuses.values()).filter((status) => status.kind === kind);
  }

  private requirePluginHost(): SynaxContributionHost {
    if (!this.pluginHost || !this.registry) {
      throw new Error('Synax plugin contributions require an explicitly injected PluginRegistry');
    }
    return this.pluginHost;
  }

  private async createHostedContribution<TType extends 'endpoint' | 'api'>(
    type: TType,
    reference: string,
    instanceId: string,
    options: JsonObject,
    lifecycle: SynaxMutationOptions,
  ): Promise<SynaxHostedContribution<TType extends 'endpoint' ? Endpoint : ApiPlugin>> {
    const host = this.requirePluginHost();
    const contributionOptions = await this.prepareContributionOptions(type, reference, instanceId, options);
    const candidate = await host.createCandidate(type, reference, instanceId, contributionOptions, {
      signal: lifecycle.signal,
      timeoutMs: lifecycle.timeoutMs ?? this.factoryTimeoutMs,
    });
    const cleanupError = await host.publish(
      `${type}:${instanceId}`,
      candidate as SynaxContributionCandidate<'endpoint' | 'api'>,
    );
    if (cleanupError) this.logger.warn(`[synax] ${type} cleanup degraded: ${instanceId}`);
    return {
      canonicalId: candidate.canonicalId,
      generation: candidate.generation,
      signal: candidate.scope.signal,
      value: candidate.value as TType extends 'endpoint' ? Endpoint : ApiPlugin,
      close: async (reason) => {
        const error = await host.withdraw(`${type}:${instanceId}`, String(reason ?? `${type} contribution closed`));
        if (error) throw error;
      },
    };
  }

  private async prepareContributionOptions(
    type: SynaxContributionAuthorizationRequest['type'],
    canonicalId: string,
    instanceId: string,
    configuration: JsonObject,
  ): Promise<JsonObject> {
    const sanitized = sanitizeContributionConfiguration(configuration);
    validateEgressConfiguration(sanitized, this.allowLoopbackEgress);
    const request: SynaxContributionAuthorizationRequest = {
      type,
      canonicalId,
      instanceId,
      fingerprint: stableJson(sanitized),
      configuration: sanitized,
    };
    if (this.authorizeContributionConfiguration && !(await this.authorizeContributionConfiguration(request))) {
      throw new Error(`Sensitive contribution configuration denied: ${canonicalId}`);
    }
    return hydrateContributionSecrets(configuration, async (field, ref) => {
      const value = this.resolveSecret
        ? await this.resolveSecret(ref, { type, canonicalId, instanceId, field })
        : ref.backend === 'env'
          ? process.env[ref.name]
          : undefined;
      if (value === undefined) throw new Error(`Secret reference is unavailable: ${canonicalId}.${field}`);
      return value;
    });
  }

  get decision(): import('@synax-ai/sdk').DecisionCapability {
    return (this._decision ??= new DecisionClient(this.dispatcherRunner, (id) => this.getGroup(id)));
  }

  get language(): LanguageClient {
    return (this._language ??= new LanguageClient(this.dispatcherRunner));
  }
}
function sanitizeContributionConfiguration(configuration: JsonObject): JsonObject {
  const sanitized: JsonObject = {};
  for (const [field, value] of Object.entries(configuration)) {
    if (isSecretField(field)) {
      const secret = secretRef(value, field);
      sanitized[field] = { backend: secret.backend, name: secret.name, revision: secret.revision };
      continue;
    }
    sanitized[field] = cloneJson(value);
  }
  return sanitized;
}

function secretRef(value: JsonValue, field: string): SecretRef {
  if (!isSecretRef(value)) throw new Error(`Persisted contribution secrets must use SecretRef: ${field}`);
  return value;
}

async function hydrateContributionSecrets(
  configuration: JsonObject,
  resolve: (field: string, ref: SecretRef) => Promise<string>,
): Promise<JsonObject> {
  const hydrated: JsonObject = {};
  for (const [field, value] of Object.entries(configuration)) {
    hydrated[field] = isSecretRef(value) ? await resolve(field, value) : cloneJson(value);
  }
  return hydrated;
}

function validateEgressConfiguration(configuration: JsonObject, allowLoopback: boolean): void {
  for (const [field, value] of Object.entries(configuration)) {
    if (typeof value !== 'string' || !/(?:url|proxy|endpoint|base)$/i.test(field)) continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`Invalid egress URL: ${field}`);
    }
    if (url.username || url.password) throw new Error(`Egress URL userinfo is forbidden: ${field}`);
    const loopback = isLoopbackHost(url.hostname);
    if (url.protocol !== 'https:' && !(allowLoopback && loopback)) {
      throw new Error(`Production egress requires HTTPS: ${field}`);
    }
    if (!allowLoopback && (loopback || isPrivateAddress(url.hostname))) {
      throw new Error(`Private egress destination is forbidden: ${field}`);
    }
  }
}

function isSecretField(field: string): boolean {
  return /(?:api[-_]?key|secret|token|password|credential|private[-_]?key)$/i.test(field);
}

function isLoopbackHost(hostname: string): boolean {
  const value = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return value === 'localhost' || value === '::1' || value.startsWith('127.');
}

function isPrivateAddress(hostname: string): boolean {
  const value = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    /^10\./.test(value) ||
    /^192\.168\./.test(value) ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(value) ||
    /^169\.254\./.test(value) ||
    value.startsWith('fc') ||
    value.startsWith('fd') ||
    value.startsWith('fe80:')
  );
}

function cloneJson(value: JsonValue): JsonValue {
  return structuredClone(value);
}

function stableJson(value: JsonObject): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, sortJson(child)]),
    );
  }
  return value;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

function createAbortError(): Error {
  const error = new Error('Operation cancelled');
  error.name = 'AbortError';
  return error;
}
