import { afterEach, describe, expect, test } from 'bun:test';
import {
  MemoryPluginSecretsBackend,
  PluginRegistry,
  createMemoryPluginRuntimeDomain,
  type DeclarativePlugin,
} from '@nerax-ai/plugin';
import type { Dispatcher, Provider, SynaxContributionHostContext } from '@synax-ai/sdk';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Synax } from '../src/synax';

const roots: string[] = [];
const registries: PluginRegistry[] = [];

afterEach(async () => {
  await Promise.allSettled(registries.splice(0).map((registry) => registry.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Synax Host-owned plugin contributions', () => {
  test('creates Provider and Dispatcher values only from canonical generation leases', async () => {
    const registry = await registryWithPlugin(providerPlugin());
    const synax = createSynax(registry);

    await synax.addProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Primary' } });
    await synax.addDispatcher({ name: 'race', use: 'test.provider/dispatch' });

    expect(synax.getProvider('primary')?.name).toBe('Primary');
    expect(synax.getDispatcher('race')?.name).toBe('race');
    expect(synax.getHostedContributionGeneration('provider', 'primary')).toBe(1);
    await expect(synax.addProvider({ id: 'bad', use: 'main' })).rejects.toThrow('canonical');
    await synax.close();
  });

  test('same-generation candidate failure keeps the previous Provider authoritative', async () => {
    const registry = await registryWithPlugin(providerPlugin());
    const synax = createSynax(registry);
    await synax.addProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Old' } });
    const previous = synax.getProvider('primary');

    await expect(
      synax.updateProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'New', fail: true } }),
    ).rejects.toThrow('candidate rejected');

    expect(synax.getProvider('primary')).toBe(previous);
    expect(synax.getProvider('primary')?.name).toBe('Old');
    await synax.close();
  });

  test('generation revocation withdraws the old Provider before later reconstruction', async () => {
    const registry = await registryWithPlugin(providerPlugin());
    const synax = createSynax(registry);
    await synax.addProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Old' } });

    const disabled = await registry.disable('test.provider');
    if (!disabled.accepted) throw new Error('disable rejected');
    await disabled.operation.wait();
    await Bun.sleep(0);

    expect(synax.getProvider('primary')).toBeUndefined();
    expect(synax.listProviderStatuses()[0]).toMatchObject({ lifecycle: 'stopped', config: 'stale' });
    await synax.close();
  });

  test('validates an unpublished Provider and releases only the rejected candidate', async () => {
    const disposed: number[] = [];
    let created = 0;
    const registry = await registryWithPlugin(providerPlugin(host => {
      const instance = ++created;
      host.defer(() => { disposed.push(instance); });
    }));
    const synax = createSynax(registry);
    await synax.addProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Old' } });
    const previous = synax.getProvider('primary');
    await expect(synax.updateProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Bad' } }, {
      async validate(candidate, signal) {
        expect(candidate.name).toBe('Bad');
        expect(signal.aborted).toBe(false);
        expect(synax.getProvider('primary')).toBe(previous);
        throw new Error('model probe rejected');
      },
    })).rejects.toThrow('model probe rejected');
    expect(synax.getProvider('primary')).toBe(previous);
    expect(disposed).toEqual([2]);
    await synax.updateProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Good' } }, {
      async validate(candidate) {
        expect(candidate.name).toBe('Good');
        expect(synax.getProvider('primary')).toBe(previous);
      },
    });
    expect(synax.getProvider('primary')?.name).toBe('Good');
    expect(disposed).toEqual([2, 1]);
    await synax.close();
    expect(disposed).toEqual([2, 1, 3]);
  });

  for (const invalidation of ['cancel', 'replace', 'remove', 'close', 'revoke', 'timeout'] as const) {
    test(`pending Provider validation cannot publish after ${invalidation}`, async () => {
      const registry = await registryWithPlugin(providerPlugin());
      const synax = createSynax(registry);
      await synax.addProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Old' } });
      const previous = synax.getProvider('primary');
      const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const cancellation = new AbortController();
      const pending = synax.updateProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Late' } }, {
        signal: cancellation.signal,
        timeoutMs: invalidation === 'timeout' ? 40 : 500,
        async validate(_candidate, signal) {
          expect(synax.getProvider('primary')).toBe(previous);
          arrived.resolve(); await release.promise;
          expect(signal.aborted).toBe(true);
        },
      });
      const settled = pending.then(() => 'published', () => 'rejected');
      // A missing validate hook must fail promptly rather than hang the suite.
      const started = await Promise.race([arrived.promise.then(() => true), settled.then(() => false)]);
      expect(started).toBe(true);
      try {
        if (invalidation === 'cancel') cancellation.abort();
        if (invalidation === 'replace') await synax.updateProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Latest' } });
        if (invalidation === 'remove') await synax.markProviderRemoved('primary');
        if (invalidation === 'close') await synax.close();
        if (invalidation === 'revoke') {
          const disabled = await registry.disable('test.provider');
          if (!disabled.accepted) throw new Error('disable rejected');
          await disabled.operation.wait();
        }
        expect(await settled).toBe('rejected');
      } finally { release.resolve(); }
      await Bun.sleep(0);
      if (invalidation === 'cancel' || invalidation === 'timeout') expect(synax.getProvider('primary')).toBe(previous);
      else if (invalidation === 'replace') expect(synax.getProvider('primary')?.name).toBe('Latest');
      else expect(synax.getProvider('primary')).toBeUndefined();
      await synax.close();
    });
  }

  test('direct Provider values obey the same pre-publication validation boundary', async () => {
    const synax = new Synax({ providers: [], groups: [], logger: testLogger() });
    const old = provider('primary', 'Old');
    await synax.addProvider(old);
    await expect(synax.updateProvider(provider('primary', 'Bad'), { validate: async () => { throw new Error('reject direct'); } })).rejects.toThrow('reject direct');
    expect(synax.getProvider('primary')).toBe(old);
    await synax.close();
  });

  test('rejected candidate cleanup remains owned and retryable without withdrawing the old Provider', async () => {
    let instances = 0, attempts = 0;
    const registry = await registryWithPlugin(providerPlugin(host => {
      if (++instances === 2) host.defer(() => {
        if (++attempts === 1) throw new Error('transport still closing');
      });
    }));
    const synax = createSynax(registry);
    await synax.addProvider({ id: 'primary', use: 'test.provider/main' });
    const old = synax.getProvider('primary');
    await expect(synax.updateProvider({ id: 'primary', use: 'test.provider/main' }, {
      validate: () => { throw new Error('invalid model catalog'); },
    })).rejects.toThrow('invalid model catalog');
    expect(attempts).toBe(1);
    expect(synax.getProvider('primary')).toBe(old);
    await synax.retryProviderCleanup('primary');
    expect(attempts).toBe(2);
    expect(synax.getProvider('primary')).toBe(old);
    await synax.close();
  });

  test('a direct-value validation timeout aborts its signal and cannot publish late', async () => {
    const synax = new Synax({ providers: [], groups: [], logger: testLogger() });
    const old = provider('primary', 'Old');
    await synax.addProvider(old);
    const release = Promise.withResolvers<void>();
    let validationSignal: AbortSignal | undefined;
    try {
      await expect(synax.updateProvider(provider('primary', 'Late'), {
        timeoutMs: 20,
        async validate(_candidate, signal) { validationSignal = signal; await release.promise; },
      })).rejects.toThrow('timed out');
      expect(validationSignal?.aborted).toBe(true);
      expect(synax.getProvider('primary')).toBe(old);
    } finally { release.resolve(); await synax.close(); }
  });

  test('same-tick cancellation does not start a queued direct Provider probe', async () => {
    const synax = new Synax({ providers: [], groups: [], logger: testLogger() });
    const abort = new AbortController();
    let probed = false;
    const pending = synax.addProvider(provider('primary', 'New'), {
      signal: abort.signal,
      validate: () => { probed = true; },
    });
    abort.abort();
    await expect(pending).rejects.toThrow();
    expect(probed).toBe(false);
    expect(synax.getProvider('primary')).toBeUndefined();
    await synax.close();
  });

  for (const action of ['cancel', 'replace', 'remove', 'close'] as const) {
    test(`pending factory aborts promptly and ${action} retains its cleanup ownership`, async () => {
      const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let created = 0;
      const registry = await registryWithPlugin(providerPlugin(async () => {
        if (++created === 2) { arrived.resolve(); await release.promise; }
      }));
      const synax = createSynax(registry, { cleanupTimeoutMs: 500 });
      await synax.addProvider({ id: 'primary', use: 'test.provider/main' });
      const abort = new AbortController();
      const pending = synax.updateProvider({ id: 'primary', use: 'test.provider/main' }, { signal: abort.signal });
      const settled = pending.then(() => 'published', () => 'rejected');
      await arrived.promise;
      let actionSettled = false;
      const actionPromise = (action === 'replace'
        ? synax.updateProvider({ id: 'primary', use: 'test.provider/main' })
        : action === 'remove' ? synax.markProviderRemoved('primary')
        : action === 'close' ? synax.close() : Promise.resolve())
        .finally(() => { actionSettled = true; });
      if (action === 'cancel') abort.abort();
      try {
        expect(await Promise.race([settled, Bun.sleep(80).then(() => 'still pending')])).toBe('rejected');
        if (action !== 'cancel') expect(actionSettled).toBe(false);
        expect(created).toBe(2);
      } finally { release.resolve(); await actionPromise; await pending.catch(() => undefined); await synax.close(); }
    });
  }

  for (const action of ['replace', 'remove', 'close'] as const) {
    test(`${action} waits for an unpublished candidate disposer`, async () => {
      const validating = Promise.withResolvers<void>(), cleanupStarted = Promise.withResolvers<void>();
      const finishCleanup = Promise.withResolvers<void>(), finishValidation = Promise.withResolvers<void>();
      let created = 0;
      const registry = await registryWithPlugin(providerPlugin(host => {
        if (++created === 2) host.defer(async () => { cleanupStarted.resolve(); await finishCleanup.promise; });
      }));
      const synax = createSynax(registry);
      await synax.addProvider({ id: 'primary', use: 'test.provider/main' });
      const pending = synax.updateProvider({ id: 'primary', use: 'test.provider/main' }, {
        validate: async () => { validating.resolve(); await finishValidation.promise; },
      }).catch(() => undefined);
      await validating.promise;
      let actionSettled = false;
      const next = (action === 'replace'
        ? synax.updateProvider({ id: 'primary', use: 'test.provider/main' })
        : action === 'remove' ? synax.markProviderRemoved('primary') : synax.close())
        .finally(() => { actionSettled = true; });
      let concurrentClose: Promise<void> | undefined;
      let concurrentClosed = false;
      try {
        await cleanupStarted.promise;
        if (action === 'close') concurrentClose = synax.close().finally(() => { concurrentClosed = true; });
        await Bun.sleep(0);
        expect(actionSettled).toBe(false);
        expect(concurrentClosed).toBe(false);
        expect(created).toBe(2);
      } finally { finishCleanup.resolve(); finishValidation.resolve(); await pending; await next; await concurrentClose; await synax.close(); }
    });
  }

  test('a stuck factory blocks reactivation and every close until actual settlement', async () => {
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let created = 0;
    const registry = await registryWithPlugin(providerPlugin(async () => {
      created++;
      arrived.resolve();
      await release.promise;
    }));
    const synax = createSynax(registry, { cleanupTimeoutMs: 20 });
    const abort = new AbortController();
    const pending = synax.addProvider({ id: 'primary', use: 'test.provider/main' }, { signal: abort.signal }).catch(() => undefined);
    await arrived.promise;
    abort.abort();
    await pending;
    try {
      await expect(synax.updateProvider({ id: 'primary', use: 'test.provider/main' })).rejects.toThrow('factory cleanup');
      expect(created).toBe(1);
      expect((await synax.markProviderRemoved('primary')).health).toBe('degraded');
      await expect(synax.close()).rejects.toThrow('cleanup failed');
      await expect(synax.close()).rejects.toThrow('cleanup failed');
      expect(synax.getRuntimeStatus().lifecycle).toBe('failed');
    } finally { release.resolve(); await pending; await synax.close(); }
    expect(synax.getRuntimeStatus().lifecycle).toBe('stopped');
  });

  test('failed disposal of a late acquired resource remains retryable', async () => {
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let canDispose = false, disposed = 0;
    const registry = await registryWithPlugin(providerPlugin(async host => {
      await host.acquire(async () => { arrived.resolve(); await release.promise; return 'transport'; }, () => {
        disposed++;
        if (!canDispose) throw new Error('late transport busy');
      });
    }));
    const synax = createSynax(registry);
    const abort = new AbortController();
    const pending = synax.addProvider({ id: 'primary', use: 'test.provider/main' }, { signal: abort.signal }).catch(() => undefined);
    await arrived.promise;
    abort.abort();
    await pending;
    release.resolve();
    try {
      await expect(synax.retryProviderCleanup('primary')).rejects.toThrow('cleanup retry failed');
      expect(disposed).toBe(2);
      expect(synax.getProvider('primary')).toBeUndefined();
    } finally { canDispose = true; await synax.retryProviderCleanup('primary'); await synax.close(); }
    expect(disposed).toBe(3);
  });

  test('concurrent close waits for the same active cleanup and retries failures', async () => {
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let canDispose = false, disposed = 0;
    const registry = await registryWithPlugin(providerPlugin(host => {
      host.defer(async () => {
        disposed++;
        started.resolve();
        await release.promise;
        if (!canDispose) throw new Error('transport busy');
      });
    }));
    const synax = createSynax(registry);
    await synax.addProvider({ id: 'primary', use: 'test.provider/main' });
    const first = synax.close().then(() => 'closed', () => 'failed');
    await started.promise;
    let secondSettled = false;
    const second = synax.close().then(() => 'closed', () => 'failed').finally(() => { secondSettled = true; });
    try {
      await Bun.sleep(0);
      expect(secondSettled).toBe(false);
    } finally { release.resolve(); }
    expect(await first).toBe('failed');
    expect(await second).toBe('failed');
    const failedAttempts = disposed;
    canDispose = true;
    await synax.close();
    expect(disposed).toBe(failedAttempts + 1);
    expect(synax.getRuntimeStatus().lifecycle).toBe('stopped');
  });

  for (const replacement of ['plugin', 'direct'] as const) {
    test(`close owns ${replacement} replacement cleanup after publication`, async () => {
      const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let created = 0, canDispose = false, attempts = 0;
      const registry = await registryWithPlugin(providerPlugin(host => {
        if (++created === 1) host.defer(async () => {
          attempts++;
          started.resolve();
          await release.promise;
          if (!canDispose) throw new Error('old transport busy');
        });
      }));
      const synax = createSynax(registry);
      await synax.addProvider({ id: 'primary', use: 'test.provider/main' });
      const update = synax.updateProvider(replacement === 'plugin'
        ? { id: 'primary', use: 'test.provider/main', options: { label: 'Published' } }
        : provider('primary', 'Published'));
      await started.promise;
      expect(synax.getProvider('primary')?.name).toBe('Published');
      let closed = false;
      const closing = synax.close().then(() => 'closed', () => 'failed').finally(() => { closed = true; });
      try {
        await Bun.sleep(0);
        expect(closed).toBe(false);
      } finally { release.resolve(); }
      await update;
      expect(await closing).toBe('failed');
      const failedAttempts = attempts;
      canDispose = true;
      await synax.close();
      expect(attempts).toBe(failedAttempts + 1);
      expect(synax.getRuntimeStatus().lifecycle).toBe('stopped');
    });
  }

  test('a subsequent update waits for committed cleanup without revoking the current Provider', async () => {
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let created = 0;
    const registry = await registryWithPlugin(providerPlugin(host => {
      if (++created === 1) host.defer(async () => { started.resolve(); await release.promise; });
    }));
    const synax = createSynax(registry);
    await synax.addProvider({ id: 'primary', use: 'test.provider/main' });
    const committed = synax.updateProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Current' } });
    await started.promise;
    const current = synax.getProvider('primary');
    const next = synax.updateProvider({ id: 'primary', use: 'test.provider/main' }, {
      validate: () => { throw new Error('next rejected'); },
    }).then(() => 'published', () => 'rejected');
    try {
      await Bun.sleep(0);
      expect(synax.getProvider('primary')).toBe(current);
      expect(created).toBe(2);
    } finally { release.resolve(); }
    await committed;
    expect(await next).toBe('rejected');
    expect(synax.getProvider('primary')).toBe(current);
    await synax.close();
  });

  test('cleanup failure keeps the new Provider active and exposes a retryable degraded status', async () => {
    let cleanupAttempts = 0;
    const registry = await registryWithPlugin(providerPlugin((host) => {
      host.defer(() => {
        cleanupAttempts++;
        if (cleanupAttempts === 1) throw new Error('cleanup busy');
      }, 'transport');
    }));
    const synax = createSynax(registry);
    await synax.addProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'Old' } });

    await synax.updateProvider({ id: 'primary', use: 'test.provider/main', options: { label: 'New' } });
    expect(synax.getProvider('primary')?.name).toBe('New');
    expect(synax.listProviderStatuses()[0]).toMatchObject({ display: 'degraded', health: 'degraded' });

    await synax.retryProviderCleanup('primary');
    expect(cleanupAttempts).toBe(2);
    expect(synax.listProviderStatuses()[0]).toMatchObject({ display: 'running', health: 'healthy' });
    await synax.close();
  });

  test('raw durable secrets are rejected while SecretRef metadata is authorized before hydration', async () => {
    const previous = process.env.SYNAX_TEST_TOKEN;
    process.env.SYNAX_TEST_TOKEN = 'runtime-secret';
    const seen: string[] = [];
    try {
      const registry = await registryWithPlugin(providerPlugin());
      const synax = createSynax(registry, {
        authorizeContributionConfiguration(request) {
          seen.push(JSON.stringify(request.configuration));
          return true;
        },
      });
      await expect(
        synax.addProvider({ id: 'raw', use: 'test.provider/main', options: { apiKey: 'plaintext' } }),
      ).rejects.toThrow('SecretRef');

      await synax.addProvider({
        id: 'safe',
        use: 'test.provider/main',
        options: { apiKey: { backend: 'env', name: 'SYNAX_TEST_TOKEN', revision: 'v1' } },
      });

      expect(seen[0]).toContain('SYNAX_TEST_TOKEN');
      expect(seen[0]).not.toContain('runtime-secret');
      await synax.close();
    } finally {
      if (previous === undefined) delete process.env.SYNAX_TEST_TOKEN;
      else process.env.SYNAX_TEST_TOKEN = previous;
    }
  });
});

function createSynax(registry: PluginRegistry, extra: Partial<ConstructorParameters<typeof Synax>[0]> = {}) {
  return new Synax({ registry, providers: [], groups: [], logger: testLogger(), ...extra });
}

async function registryWithPlugin(plugin: DeclarativePlugin): Promise<PluginRegistry> {
  const root = mkdtempSync(join(tmpdir(), 'synax-core-plugin-'));
  roots.push(root);
  const registry = new PluginRegistry({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `synax-test:${crypto.randomUUID()}`,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('test'),
    }),
  });
  registries.push(registry);
  await registry.start();
  const result = await registry.register(plugin, { enabled: true });
  if (!result.accepted) throw new Error('registration rejected');
  const outcome = await result.operation.wait();
  if (outcome.status !== 'succeeded') throw new Error(outcome.diagnostic?.message ?? outcome.status);
  return registry;
}

function providerPlugin(onCreate?: (host: SynaxContributionHostContext<Provider>) => void | Promise<void>): DeclarativePlugin {
  return {
    manifest: {
      manifestVersion: 1,
      id: 'test.provider',
      name: 'Test Provider',
      version: '1.0.0',
      runtime: { main: 'inline' },
      contributes: {
        provider: {
          id: 'main',
          executable: true,
          schema: {
            fields: [
              { name: 'label', type: 'string', default: 'Provider' },
              { name: 'fail', type: 'boolean', default: false },
              { name: 'apiKey', type: 'string', secret: true },
            ],
          },
        },
        dispatcher: { id: 'dispatch', executable: true },
      },
    },
    setup(ctx) {
      ctx.bind({
        type: 'provider',
        id: 'main',
        factory: async (options, host: SynaxContributionHostContext<Provider>) => {
          if (options.fail) throw new Error('candidate rejected');
          await onCreate?.(host);
          return provider(host.instanceId, String(options.label ?? 'Provider'));
        },
      });
      ctx.bind({
        type: 'dispatcher',
        id: 'dispatch',
        factory: (_options, host: SynaxContributionHostContext<Dispatcher>) => ({
          name: host.instanceId,
          dispatch: async (_context, candidates, execute) => execute(candidates[0]!.provider, ''),
          dispatchStream: async function* (_context, candidates, execute) {
            yield* execute(candidates[0]!.provider, '');
          },
        }),
      });
    },
  };
}

function provider(id: string, name: string): Provider {
  return {
    id,
    name,
    language: {
      generate: async () => ({ id: 'r', created: 0, model: 'm', choices: [] }),
      stream: async function* () {},
      models: async () => [],
    },
  };
}

function testLogger(): any {
  const logger = { debug() {}, info() {}, warn() {}, error() {}, scope: () => logger, withContext: () => logger };
  return logger;
}
