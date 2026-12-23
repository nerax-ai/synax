import {
  EffectScope,
  FilesystemPluginSource,
  normalizeContributionDescriptors,
  type ContributionLease,
  type FilesystemPluginSourceOptions,
  type JsonObject,
  type PluginRegistry,
  type SupplyCatalogEntry,
} from '@nerax-ai/plugin';
import {
  isSynaxContributionType,
  parseSynaxContributionReference,
  type Logger,
  type SynaxContributionHostContext,
  type SynaxContributionMap,
  type SynaxContributionType,
} from '@synax-ai/sdk';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

export async function convergeSynaxPluginSources(
  registry: PluginRegistry,
  sources: readonly string[],
  options: { enabled: boolean; timeoutMs?: number; signal?: AbortSignal; context?: unknown },
): Promise<void> {
  await registry.start();
  for (const source of sources) {
    options.signal?.throwIfAborted();
    const mutation = await registry.install(source, {
      enabled: options.enabled,
      signal: options.signal,
      context: options.context,
    });
    if (!mutation.accepted) throw new Error(`Plugin desired revision conflict: ${mutation.currentRevision}`);
    const outcome = await waitForManagerOperation(
      mutation.operation.wait(options.context),
      options.timeoutMs,
      `plugin source ${source}`,
      options.signal,
    );
    if (outcome.status !== 'succeeded') {
      throw new Error(outcome.diagnostic?.message ?? `Plugin source ${source} settled as ${outcome.status}`);
    }
  }
}

export interface SynaxContributionDescriptorView {
  pluginId: string;
  contributionId: string;
  canonicalId: string;
  type: SynaxContributionType;
  executable: boolean;
  displayName?: string;
  description?: string;
  schema?: import('@nerax-ai/plugin').Schema;
  defaultOptions?: JsonObject;
  metadata?: JsonObject;
}

export function contributionDescriptorsFromCatalog(
  catalog: readonly Pick<SupplyCatalogEntry, 'id' | 'manifest'>[],
  type?: SynaxContributionType,
): SynaxContributionDescriptorView[] {
  const result: SynaxContributionDescriptorView[] = [];
  for (const entry of catalog) {
    const normalized = normalizeContributionDescriptors(entry.manifest.contributes ?? {});
    if (!normalized.ok || !normalized.descriptors) continue;
    for (const descriptor of normalized.descriptors) {
      if (!isSynaxContributionType(descriptor.type) || (type && descriptor.type !== type)) continue;
      result.push({
        pluginId: entry.id,
        contributionId: descriptor.id,
        canonicalId: `${entry.id}/${descriptor.id}`,
        type: descriptor.type,
        executable: descriptor.executable,
        displayName: descriptor.displayName,
        description: descriptor.description,
        schema: descriptor.schema,
        defaultOptions: descriptor.defaultOptions,
        metadata: descriptor.metadata,
      });
    }
  }
  return result.sort((left, right) => left.canonicalId.localeCompare(right.canonicalId));
}

export async function listSynaxContributionDescriptors(
  registry: PluginRegistry,
  type?: SynaxContributionType,
  context?: unknown,
): Promise<SynaxContributionDescriptorView[]> {
  return contributionDescriptorsFromCatalog(await registry.listCatalog(context), type);
}

export async function inspectSynaxPluginSource(
  source: string,
  options: Omit<FilesystemPluginSourceOptions, 'runtimeDomainId' | 'pluginsDir'> = {},
): Promise<{ id: string; packageName?: string; version: string; manifest: import('@nerax-ai/plugin').PluginManifest }> {
  const root = mkdtempSync(join(tmpdir(), 'synax-plugin-inspect-'));
  try {
    const inspector = new FilesystemPluginSource({
      ...options,
      runtimeDomainId: `synax-offline-inspection:${crypto.randomUUID()}`,
      pluginsDir: root,
    });
    const inspected = await inspector.inspect(source);
    return {
      id: inspected.id,
      packageName: inspected.packageName,
      version: inspected.version,
      manifest: inspected.manifest,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export interface SynaxContributionCandidate<TType extends SynaxContributionType> {
  type: TType;
  canonicalId: string;
  generation: number;
  value: SynaxContributionMap[TType];
  scope: EffectScope;
}

interface ActiveContribution {
  canonicalId: string;
  generation: number;
  scope: EffectScope;
}

export class SynaxContributionHost {
  readonly #registry: PluginRegistry;
  readonly #logger: Logger;
  readonly #cleanupTimeoutMs: number;
  readonly #active = new Map<string, ActiveContribution>();
  readonly #failedCleanup = new Map<string, EffectScope[]>();
  readonly #factories = new Map<string, Set<{ scope: EffectScope; settled: Promise<void> }>>();
  #closed = false;
  #closing?: Promise<void>;

  constructor(options: { registry: PluginRegistry; logger: Logger; cleanupTimeoutMs?: number }) {
    this.#registry = options.registry;
    this.#logger = options.logger;
    this.#cleanupTimeoutMs = positiveTimeout(options.cleanupTimeoutMs ?? 10_000);
  }

  async createCandidate<TType extends SynaxContributionType>(
    type: TType,
    reference: string,
    instanceId: string,
    options: JsonObject = {},
    lifecycle: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<SynaxContributionCandidate<TType>> {
    if (this.#closed) throw new Error('Synax contribution Host is closed');
    const parsed = parseSynaxContributionReference(reference);
    const lease = (await this.#registry.resolveContribution(
      parsed.pluginId,
      type,
      parsed.contributionId,
    )) as ContributionLease<SynaxContributionMap[TType], SynaxContributionHostContext<SynaxContributionMap[TType]>>;
    if (lease.descriptor.type !== type || lease.canonicalId !== parsed.canonicalId) {
      throw new Error(`Synax contribution type mismatch: ${parsed.canonicalId}`);
    }
    const scope = new EffectScope({ name: `${type}:${instanceId}`, signal: lifecycle.signal, cleanupTimeoutMs: this.#cleanupTimeoutMs });
    const context: SynaxContributionHostContext<SynaxContributionMap[TType]> = {
      instanceId,
      signal: scope.signal,
      logger: this.#logger.scope(`${type}:${instanceId}`),
      abort: (reason) => scope.abort(reason),
      dispose: (_value, reason) => scope.close(reason),
      defer: (disposer, label) => scope.defer(disposer, label),
      acquire: (acquire, dispose, label) => scope.acquire(acquire, dispose, label),
    };
    const key = `${type}:${instanceId}`;
    if (this.#closed) scope.abort(new Error('Synax contribution Host is closed'));
    const work = lease.invoke(options, context);
    // Observe the factory result before its cleanup can abort the scope and mask the original error.
    const waiting = waitForCandidate(work, scope, lifecycle.timeoutMs, `${type} factory ${instanceId}`);
    const factory = { scope, settled: Promise.resolve() };
    const factories = this.#factories.get(key) ?? new Set<typeof factory>();
    factories.add(factory);
    this.#factories.set(key, factories);
    factory.settled = work.then(() => undefined, error => this.discard(key, scope, error));
    void factory.settled.then(() => {
      factories.delete(factory);
      if (!factories.size && this.#factories.get(key) === factories) this.#factories.delete(key);
    });
    try {
      const value = await waiting;
      return { type, canonicalId: parsed.canonicalId, generation: lease.generation, value, scope };
    } catch (error) {
      await this.discard(key, scope, error);
      throw error;
    }
  }

  async publish<TType extends SynaxContributionType>(
    key: string,
    candidate: SynaxContributionCandidate<TType>,
  ): Promise<Error | undefined> {
    if (this.#closed) {
      await candidate.scope.close(new Error('Synax contribution Host is closed')).catch(() => undefined);
      throw new Error('Synax contribution Host is closed');
    }
    const previous = this.#active.get(key);
    this.#active.set(key, candidate);
    candidate.scope.signal.addEventListener(
      'abort',
      () => {
        if (this.#active.get(key)?.scope === candidate.scope) this.#active.delete(key);
      },
      { once: true },
    );
    if (!previous) return undefined;
    try {
      await previous.scope.close(new Error(`Contribution replaced: ${key}`));
      return undefined;
    } catch (error) {
      this.#rememberFailedCleanup(key, previous.scope);
      return asError(error);
    }
  }

  activeGeneration(key: string): number | undefined {
    return this.#active.get(key)?.generation;
  }

  isActive(key: string, scope: EffectScope): boolean {
    return this.#active.get(key)?.scope === scope && scope.active;
  }

  async withdraw(key: string, reason = `Contribution removed: ${key}`): Promise<Error | undefined> {
    const active = this.#active.get(key);
    this.#active.delete(key);
    if (!active) return undefined;
    try {
      await active.scope.close(new Error(reason));
      return undefined;
    } catch (error) {
      this.#rememberFailedCleanup(key, active.scope);
      return asError(error);
    }
  }

  async discard(key: string, scope: EffectScope, reason: unknown): Promise<void> {
    try {
      await scope.close(reason);
      // A late acquire may fail disposal after the original close already completed.
      if (scope.ownedEffectCount > 0) this.#rememberFailedCleanup(key, scope);
    } catch {
      this.#rememberFailedCleanup(key, scope);
    }
  }

  async retryCleanup(key: string): Promise<void> {
    await waitForManagerOperation(
      Promise.all([...this.#factories.get(key) ?? []].map(factory => factory.settled)),
      this.#cleanupTimeoutMs,
      `Contribution factory cleanup ${key}`,
    );
    const failed = this.#failedCleanup.get(key) ?? [];
    const remaining: EffectScope[] = [];
    const errors: unknown[] = [];
    for (const scope of failed) {
      try {
        await scope.retryFailedCleanup();
      } catch (error) {
        remaining.push(scope);
        errors.push(error);
      }
    }
    if (remaining.length > 0) this.#failedCleanup.set(key, remaining);
    else this.#failedCleanup.delete(key);
    if (errors.length > 0) throw new AggregateError(errors, `Contribution cleanup retry failed: ${key}`);
  }

  close(): Promise<void> {
    this.#closing ??= this.closeContributions().catch(error => {
      this.#closing = undefined;
      throw error;
    });
    return this.#closing;
  }

  private async closeContributions(): Promise<void> {
    this.#closed = true;
    for (const factories of this.#factories.values()) {
      for (const factory of factories) factory.scope.abort(new Error('Synax contribution Host is closed'));
    }
    const errors: unknown[] = [];
    for (const [key, active] of [...this.#active].reverse()) {
      this.#active.delete(key);
      try {
        await active.scope.close(new Error('Synax contribution Host closed'));
      } catch (error) {
        this.#rememberFailedCleanup(key, active.scope);
        errors.push(error);
      }
    }
    for (const key of new Set([...this.#factories.keys(), ...this.#failedCleanup.keys()])) {
      try {
        await this.retryCleanup(key);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Synax contribution Host cleanup failed');
  }

  #rememberFailedCleanup(key: string, scope: EffectScope): void {
    const scopes = this.#failedCleanup.get(key) ?? [];
    if (!scopes.includes(scope)) scopes.push(scope);
    this.#failedCleanup.set(key, scopes);
  }
}

async function waitForCandidate<T>(
  work: Promise<T>,
  scope: EffectScope,
  timeoutMs: number | undefined,
  label: string,
): Promise<T> {
  try {
    return await waitForManagerOperation(work, timeoutMs, label, scope.signal);
  } catch (error) {
    scope.abort(error);
    throw error;
  }
}

export function waitForManagerOperation<T>(
  work: Promise<T>,
  timeoutMs: number | undefined,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if ((!timeoutMs || timeoutMs <= 0) && !signal) return work;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      action();
    };
    const onAbort = () => finish(() => reject(abortError()));
    const timer =
      timeoutMs && timeoutMs > 0
        ? setTimeout(() => finish(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`))), timeoutMs)
        : undefined;
    work.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function positiveTimeout(value: number): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error('cleanupTimeoutMs must be positive');
  return value;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function abortError(): Error {
  const error = new Error('Operation cancelled');
  error.name = 'AbortError';
  return error;
}
