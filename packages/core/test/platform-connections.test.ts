import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginRegistry, createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend, definePlugin } from '@nerax-ai/plugin';
import type { SynaxContributionHostContext, Provider } from '@synax-ai/sdk';
import { Synax } from '../src/synax';

test('connection-scoped Synax hosts isolate credentials, rotation and cleanup even with identical public IDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'synax-platform-connections-'));
  const registry = new PluginRegistry({ domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: crypto.randomUUID(), root, secretsBackend: new MemoryPluginSecretsBackend('test'),
  }) });
  const calls: string[] = [], disposed: string[] = [], authorizations: string[] = [];
  const hosts: Synax[] = [];
  const barrier = Promise.withResolvers<void>();
  let concurrent = 0;
  try {
    await registry.start();
    const installed = await registry.register(definePlugin({
      manifest: { manifestVersion: 1, id: 'test.isolated-provider', name: 'Isolated transport fixture', version: '1.0.0',
        runtime: { main: 'inline' }, contributes: { provider: { id: 'main', executable: true, schema: { fields: [
          { name: 'apiKey', type: 'string', secret: true },
        ] } } } },
      setup(ctx) { ctx.bind({ type: 'provider', id: 'main', factory(options, host: SynaxContributionHostContext<Provider>) {
        const key = String(options.apiKey);
        host.defer(() => { disposed.push(key); });
        return { id: host.instanceId, name: 'Shared public provider name', language: {
          async generate(request) {
            host.signal.throwIfAborted();
            calls.push(key);
            if (++concurrent <= 2) { if (concurrent === 2) barrier.resolve(); await barrier.promise; }
            return { id: 'response', created: 0, model: request.model, choices: [] };
          },
          async *stream(request) {
            host.signal.throwIfAborted();
            request.abortSignal?.throwIfAborted();
            calls.push(key);
            yield { type: 'text-delta' as const, id: 'part', delta: 'ok' };
            yield { type: 'finish' as const, finishReason: 'stop' as const };
          },
          async models() { return []; },
        } };
      } }); },
    }), { enabled: true });
    if (!installed.accepted) throw new Error('fixture registration rejected');
    expect((await installed.operation.wait()).status).toBe('succeeded');
    const logger = { debug() {}, info() {}, warn() {}, error() {}, scope() { return this; }, withContext() { return this; } };
    for (const owner of ['alice', 'bob']) {
      hosts.push(new Synax({ registry, providers: [], groups: [{ id: 'chat', members: [{ provider: 'primary', model: 'model' }] }], logger,
        authorizeContributionConfiguration(configuration) {
          authorizations.push(JSON.stringify(configuration)); return true;
        },
        resolveSecret(ref) { return `${owner}-credential-${ref.revision}`; },
      }));
    }
    const declaration = (revision: string) => ({ id: 'primary', use: 'test.isolated-provider/main', options: {
      apiKey: { backend: 'vault', name: 'same-connection-name', revision },
    } });
    await Promise.all(hosts.map(host => host.addProvider(declaration('v1'))));
    await Promise.all(hosts.map(host => host.language.generate({ model: 'chat', messages: [] })));
    expect(calls.slice().sort()).toEqual(['alice-credential-v1', 'bob-credential-v1']);
    expect(authorizations.every(item => !item.includes('credential-'))).toBe(true);
    expect(JSON.stringify(hosts.map(host => host.listProviderStatuses()))).not.toContain('credential-');
    const bobProvider = hosts[1]!.getProvider('primary');
    await hosts[0]!.updateProvider(declaration('v2'));
    expect(disposed).toEqual(['alice-credential-v1']);
    expect(hosts[1]!.getProvider('primary')).toBe(bobProvider);
    await Promise.all(hosts.map(host => Array.fromAsync(host.language.stream({ model: 'chat', messages: [] }))));
    expect(calls.slice(-2).sort()).toEqual(['alice-credential-v2', 'bob-credential-v1']);
    await hosts[0]!.close();
    expect(disposed).toEqual(['alice-credential-v1', 'alice-credential-v2']);
    await hosts[1]!.language.generate({ model: 'chat', messages: [] });
    expect(calls.at(-1)).toBe('bob-credential-v1');
  } finally {
    barrier.resolve();
    await Promise.all(hosts.map(host => host.close()));
    await registry.close();
    await rm(root, { recursive: true, force: true });
  }
});
