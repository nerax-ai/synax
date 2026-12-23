import { resolveRuntimeDomainIdentity, type PluginRegistry } from '@nerax-ai/plugin';
import { createHash, randomUUID } from 'crypto';
import { redactSecrets } from '@synax-ai/sdk';
import { convergeSynaxPluginSources } from '@synax-ai/core';
import type { ConfigStore, ServerConfig } from './types';

export interface SynaxRuntimeIdentityOptions {
  mode?: 'retain' | 'clone' | 'import';
  importedRuntimeDomainId?: string;
  claimedRuntimeDomainIds?: readonly string[];
}

export async function ensureSynaxRuntimeIdentity(
  configStore: ConfigStore,
  initial: ServerConfig,
  options: SynaxRuntimeIdentityOptions = {},
): Promise<NonNullable<ServerConfig['pluginRuntime']>> {
  const current = initial.pluginRuntime;
  const mode = options.mode ?? (current ? 'retain' : 'clone');
  const identity = resolveRuntimeDomainIdentity({
    mode: mode === 'clone' && !current ? 'create' : mode,
    storedRuntimeDomainId: current?.runtimeDomainId,
    importedRuntimeDomainId: options.importedRuntimeDomainId,
    claimedRuntimeDomainIds: options.claimedRuntimeDomainIds,
    generate: () => `synax:${randomUUID()}`,
  });
  const next =
    mode === 'retain' && current
      ? current
      : {
          runtimeDomainId: identity.runtimeDomainId,
          profileId: randomUUID(),
        };
  if (!current || current.runtimeDomainId !== next.runtimeDomainId || current.profileId !== next.profileId) {
    await updateRuntimeRecord(configStore, next);
  }
  return next;
}

export async function bootstrapSynaxPlugins(input: {
  registry: PluginRegistry;
  configStore: ConfigStore;
  config: ServerConfig;
  runtime: NonNullable<ServerConfig['pluginRuntime']>;
  timeoutMs: number;
  context: unknown;
}): Promise<{ state: 'complete' | 'failed'; error?: string }> {
  const sourceDigest = pluginSourceDigest(input.config.plugins ?? []);
  const previous = input.runtime.bootstrap;
  if (previous?.state === 'complete' && previous.sourceDigest === sourceDigest) return { state: 'complete' };
  await updateRuntimeRecord(input.configStore, {
    ...input.runtime,
    bootstrap: { sourceDigest, state: 'pending' },
  });
  try {
    await convergeSynaxPluginSources(input.registry, input.config.plugins ?? [], {
      enabled: true,
      timeoutMs: input.timeoutMs,
      context: input.context,
    });
    const snapshot = await input.registry.snapshot(input.context);
    await updateRuntimeRecord(input.configStore, {
      ...input.runtime,
      bootstrap: {
        sourceDigest,
        state: 'complete',
        completionRevision: snapshot.desiredRevision,
      },
    });
    return { state: 'complete' };
  } catch (error) {
    const message = String(redactSecrets(error instanceof Error ? error.message : String(error)));
    await updateRuntimeRecord(input.configStore, {
      ...input.runtime,
      bootstrap: { sourceDigest, state: 'failed', error: message },
    });
    return { state: 'failed', error: message };
  }
}

export function pluginSourceDigest(sources: readonly string[]): string {
  const normalized = [...sources].map((source) => source.trim()).filter(Boolean).sort();
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

async function updateRuntimeRecord(
  configStore: ConfigStore,
  pluginRuntime: NonNullable<ServerConfig['pluginRuntime']>,
): Promise<void> {
  const current = await configStore.getConfig();
  await configStore.updateConfig({ ...current, pluginRuntime });
}
