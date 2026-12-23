import { checkResult } from '../src/checks';
import { costsSchema } from '../src/costs';
import { diagnosticsSchema } from '../src/diagnostics';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  MemoryPluginSecretsBackend,
  PluginRegistry,
  createMemoryPluginRuntimeDomain,
  type DeclarativePlugin,
} from '@nerax-ai/plugin';
import type { ConfigStore, ServerConfig } from '../src/types';
import type {
  EndpointRouter,
  GroupConfig,
  PluginAdminContext,
  ProviderConfig,
  SynaxContributionHostContext,
} from '@synax-ai/sdk';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createServer } from '../src/server';
import { bootstrapSynaxPlugins, ensureSynaxRuntimeIdentity } from '../src/plugin-bootstrap';

const roots: string[] = [];
const closeables: Array<{ close(): Promise<void> }> = [];
let endpointCleanupCount = 0;

afterEach(async () => {
  await Promise.allSettled(closeables.splice(0).map((value) => value.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  endpointCleanupCount = 0;
});

describe('Synax Server plugin administration', () => {
  test('builds trusted context from transport and ignores forged client claims', async () => {
    const registry = await pluginRegistry();
    const store = new MemoryConfigStore({
      appName: `synax-server-${crypto.randomUUID()}`,
      management: {
        allowRemote: true,
        principals: [{ id: 'agent-1', token: 'agent-token', kind: 'agent' }],
      },
    });
    const host = await createServer({ configStore: store, registry, registryOwnership: 'borrowed' });
    closeables.push(host, registry);

    const response = await host.app.request(
      'https://example.com/api/plugins/actions',
      {
        method: 'POST',
        headers: { authorization: 'Bearer agent-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'plugin.disable',
          pluginId: 'test.server',
          context: { principalId: 'forged-admin', grants: ['plugins.manage'] },
        }),
      },
      { remoteAddress: '203.0.113.4' },
    );
    const result = await response.json();

    expect(response.status).toBe(403);
    expect(result).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  test('rejects plaintext non-loopback, spoofed proxy headers, URL credentials, and unauthenticated descriptor reads', async () => {
    const registry = await pluginRegistry();
    const store = new MemoryConfigStore({
      appName: `synax-server-${crypto.randomUUID()}`,
      management: { allowRemote: true, authToken: 'operator-token', trustedProxy: { addresses: ['10.0.0.2'] } },
    });
    const host = await createServer({ configStore: store, registry, registryOwnership: 'borrowed' });
    closeables.push(host, registry);

    const plaintext = await host.app.request(
      'http://example.com/api/plugins/snapshot',
      { headers: { authorization: 'Bearer operator-token' } },
      { remoteAddress: '203.0.113.4' },
    );
    const spoofed = await host.app.request(
      'http://example.com/api/plugins/snapshot',
      { headers: { authorization: 'Bearer operator-token', 'x-forwarded-proto': 'https' } },
      { remoteAddress: '203.0.113.4' },
    );
    const credentialUrl = await host.app.request(
      '/api/plugins/events?access_token=leak',
      {},
      { remoteAddress: '127.0.0.1' },
    );
    const descriptorRead = await host.app.request(
      'https://example.com/api/plugins/descriptors',
      {},
      { remoteAddress: '203.0.113.4' },
    );

    expect(plaintext.status).toBe(403);
    expect(spoofed.status).toBe(403);
    expect(credentialUrl.status).toBe(403);
    expect(descriptorRead.status).toBe(403);
  });

  test('accepts direct TLS and a correctly configured trusted proxy', async () => {
    const registry = await pluginRegistry();
    const store = new MemoryConfigStore({
      appName: `synax-server-${crypto.randomUUID()}`,
      management: { allowRemote: true, authToken: 'operator-token', trustedProxy: { addresses: ['10.0.0.2'] } },
    });
    const host = await createServer({ configStore: store, registry, registryOwnership: 'borrowed' });
    closeables.push(host, registry);

    const direct = await host.app.request(
      'https://example.com/api/plugins/snapshot',
      { headers: { authorization: 'Bearer operator-token' } },
      { remoteAddress: '203.0.113.4' },
    );
    const proxy = await host.app.request(
      'http://example.com/api/plugins/snapshot',
      { headers: { authorization: 'Bearer operator-token', 'x-forwarded-proto': 'https' } },
      { remoteAddress: '10.0.0.2' },
    );

    expect(direct.status).toBe(200);
    expect(proxy.status).toBe(200);
    expect(structuredClone(await direct.json())).toBeTruthy();
  });

  test('serves the same serializable operation identity over HTTP without Synax OperationRegistry wrapping', async () => {
    const registry = await pluginRegistry();
    const host = await createServer({
      configStore: new MemoryConfigStore({ appName: `synax-server-${crypto.randomUUID()}` }),
      registry,
      registryOwnership: 'borrowed',
    });
    closeables.push(host, registry);

    const mutationResponse = await action(host, { type: 'plugin.disable', pluginId: 'test.server' });
    const mutation = await mutationResponse.json();
    const waitResponse = await action(host, {
      type: 'operation.wait',
      operationId: mutation.data.operationId,
      timeoutMs: 5_000,
    });
    const waited = await waitResponse.json();
    const productOperations = await host.app.request(
      `/api/operations?operationId=${encodeURIComponent(mutation.data.operationId)}`,
      {},
      { remoteAddress: '127.0.0.1' },
    );
    const productEvents = await productOperations.json();

    expect(waited).toMatchObject({
      ok: true,
      data: { id: mutation.data.operationId, managerEpoch: mutation.data.managerEpoch, status: 'succeeded' },
    });
    expect(productEvents.data.events).toEqual([]);
    expect(JSON.parse(JSON.stringify(waited))).toEqual(waited);
  });

  test('tombstones a stable Endpoint route when its plugin generation is revoked', async () => {
    const registry = await pluginRegistry();
    const host = await createServer({
      configStore: new MemoryConfigStore({
        appName: `synax-server-${crypto.randomUUID()}`,
        endpoints: [{ use: 'test.server/echo', basePath: '/echo' }],
      }),
      registry,
      registryOwnership: 'borrowed',
    });
    closeables.push(host, registry);

    expect((await host.app.request('/echo/ping')).status).toBe(200);
    const mutation = await (await action(host, { type: 'plugin.disable', pluginId: 'test.server' })).json();
    await action(host, { type: 'operation.wait', operationId: mutation.data.operationId, timeoutMs: 5_000 });
    await Bun.sleep(0);

    const revoked = await host.app.request('/echo/ping');
    expect(revoked.status).toBe(410);
    expect((await revoked.json()).code).toBe('plugin_route_tombstone');
  });

  test('fully resyncs configured contributions from an authoritative snapshot after a Manager gap', async () => {
    const registry = await pluginRegistry();
    const deliveries = controlledDeliveries();
    registry.subscribe = async () => deliveries.subscription as any;
    const host = await createServer({
      configStore: new MemoryConfigStore({
        appName: `synax-server-${crypto.randomUUID()}`,
        endpoints: [{ use: 'test.server/echo', basePath: '/echo' }],
      }),
      registry,
      registryOwnership: 'borrowed',
    });
    closeables.push(host, registry);

    const refreshed = await registry.refresh('test.server');
    if (!refreshed.accepted) throw new Error('refresh conflict');
    await refreshed.operation.wait();
    expect((await host.app.request('/echo/ping')).status).toBe(410);
    const snapshot = await registry.snapshot();

    deliveries.push({ type: 'gap', afterCursor: 0, watermark: snapshot.watermark });

    await expectEventually(async () => (await host.app.request('/echo/ping')).status, 200);
  });

  test('tombstones and closes a removed Endpoint Host handle immediately', async () => {
    const registry = await pluginRegistry();
    const host = await createServer({
      configStore: new MemoryConfigStore({
        appName: `synax-server-${crypto.randomUUID()}`,
        endpoints: [{ use: 'test.server/echo', basePath: '/echo' }],
      }),
      registry,
      registryOwnership: 'borrowed',
    });
    closeables.push(host, registry);

    const response = await host.app.request(
      `/api/endpoints/${encodeURIComponent('test.server/echo')}`,
      { method: 'DELETE' },
      { remoteAddress: '127.0.0.1' },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { cleanup: { status: 'complete' } } });
    expect(endpointCleanupCount).toBe(1);
    expect((await host.app.request('/echo/ping')).status).toBe(410);
  });

  test('keeps Endpoint removal authoritative while reporting retryable cleanup degradation', async () => {
    const registry = await pluginRegistry();
    const host = await createServer({
      configStore: new MemoryConfigStore({
        appName: `synax-server-${crypto.randomUUID()}`,
        endpoints: [{ use: 'test.server/echo', basePath: '/echo', options: { failCleanup: true } }],
      }),
      registry,
      registryOwnership: 'borrowed',
    });
    closeables.push(host, registry);

    const response = await host.app.request(
      `/api/endpoints/${encodeURIComponent('test.server/echo')}`,
      { method: 'DELETE' },
      { remoteAddress: '127.0.0.1' },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { cleanup: { status: 'degraded', retryable: true, error: expect.any(String) } },
    });
    expect((await host.app.request('/echo/ping')).status).toBe(410);
  });

  test('reports complete pending_restart state for new route topology', async () => {
    const registry = await pluginRegistry();
    const host = await createServer({
      configStore: new MemoryConfigStore({ appName: `synax-server-${crypto.randomUUID()}` }),
      registry,
      registryOwnership: 'borrowed',
    });
    closeables.push(host, registry);

    const response = await host.app.request(
      '/api/endpoints',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ use: 'test.server/echo', basePath: '/new-echo' }),
      },
      { remoteAddress: '127.0.0.1' },
    );
    const result = await response.json();

    expect(result.data.pendingRestart).toMatchObject({
      state: 'pending_restart',
      desiredRevision: expect.any(Number),
      pendingConfigurationRevision: 1,
      effectiveConfigurationStatus: 'unavailable',
      restartOwner: 'synax-server',
      restartAction: 'restart',
      confirmation: 'pending',
    });
  });

  test('starts the authenticated administration plane in degraded recovery mode after bootstrap failure', async () => {
    const store = new MemoryConfigStore({
      appName: `synax-bootstrap-${crypto.randomUUID()}`,
      plugins: ['file:/definitely/missing/synax-plugin'],
    });
    const host = await createServer({ configStore: store });
    closeables.push(host);

    const snapshot = await host.app.request('/api/plugins/snapshot', {}, { remoteAddress: '127.0.0.1' });
    const config = await store.getConfig();

    expect(snapshot.status).toBe(200);
    expect(config.pluginRuntime?.bootstrap).toMatchObject({ state: 'failed', sourceDigest: expect.any(String) });
  });

  test('retains identity on move, creates a new identity for clone, and rejects imported collisions', async () => {
    const store = new MemoryConfigStore({ appName: `synax-profile-${crypto.randomUUID()}` });
    const created = await ensureSynaxRuntimeIdentity(store, await store.getConfig());
    const retained = await ensureSynaxRuntimeIdentity(store, await store.getConfig(), { mode: 'retain' });
    const cloned = await ensureSynaxRuntimeIdentity(store, await store.getConfig(), { mode: 'clone' });

    expect(retained.runtimeDomainId).toBe(created.runtimeDomainId);
    expect(cloned.runtimeDomainId).not.toBe(created.runtimeDomainId);
    await expect(
      ensureSynaxRuntimeIdentity(store, await store.getConfig(), {
        mode: 'import',
        importedRuntimeDomainId: created.runtimeDomainId,
        claimedRuntimeDomainIds: [created.runtimeDomainId],
      }),
    ).rejects.toThrow('collision');
  });

  test('resumes incomplete bootstrap and never reseeds a completed digest', async () => {
    const store = new MemoryConfigStore({ plugins: ['source-a'] });
    const runtime = await ensureSynaxRuntimeIdentity(store, await store.getConfig());
    let installs = 0;
    const fakeRegistry = {
      async start() {},
      async install() {
        installs++;
        return {
          accepted: true,
          desiredRevision: installs,
          targetGenerations: {},
          operation: {
            id: `epoch:${installs}`,
            managerEpoch: 'epoch',
            affectedPluginIds: [],
            acceptedDesiredRevision: installs,
            targetGenerations: {},
            query: async () => operationResult(installs),
            wait: async () => operationResult(installs),
            cancel: async () => false,
          },
        };
      },
      async snapshot() {
        return { managerEpoch: 'epoch', desiredRevision: installs, watermark: 0, plugins: {} };
      },
    } as unknown as PluginRegistry;

    await bootstrapSynaxPlugins({
      registry: fakeRegistry,
      configStore: store,
      config: await store.getConfig(),
      runtime,
      timeoutMs: 100,
      context: {},
    });
    await bootstrapSynaxPlugins({
      registry: fakeRegistry,
      configStore: store,
      config: await store.getConfig(),
      runtime: (await store.getConfig()).pluginRuntime!,
      timeoutMs: 100,
      context: {},
    });

    expect(installs).toBe(1);
    expect((await store.getConfig()).pluginRuntime?.bootstrap?.state).toBe('complete');
  });

  test('releases an owned Registry writer lease after partial startup failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synax-startup-cleanup-'));
    roots.push(root);
    const runtimeDomainId = `synax-startup:${crypto.randomUUID()}`;
    const registry = new PluginRegistry({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId,
        root,
        secretsBackend: new MemoryPluginSecretsBackend('startup-failure'),
      }),
    });
    let closeCalls = 0;
    const originalClose = registry.close.bind(registry);
    registry.close = async () => {
      closeCalls++;
      return originalClose();
    };
    registry.subscribe = async () => {
      throw new Error('forced subscription startup failure');
    };

    await expect(
      createServer({
        configStore: new MemoryConfigStore({ appName: `synax-server-${crypto.randomUUID()}` }),
        registry,
        registryOwnership: 'owned',
      }),
    ).rejects.toThrow('forced subscription startup failure');
    expect(closeCalls).toBe(1);

    const successor = new PluginRegistry({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId,
        root,
        secretsBackend: new MemoryPluginSecretsBackend('startup-successor'),
      }),
    });
    await expect(successor.start()).resolves.toBeUndefined();
    closeables.push(successor);
  });

  test('uses snapshot watermarks, reports gaps for resnapshot, and closes on live authorization loss', async () => {
    const registry = await pluginRegistry();
    const store = new MemoryConfigStore({
      appName: `synax-server-${crypto.randomUUID()}`,
      management: {
        principals: [{ id: 'observer', token: 'observer-token', grants: ['plugins.observe'] }],
        pluginSubscriptions: {
          global: 1,
          perPrincipal: 1,
          creationsPerMinute: 10,
          idleTimeoutMs: 5_000,
          maximumLifetimeMs: 5_000,
          snapshotBytes: 1024 * 1024,
        },
      },
    });
    const host = await createServer({ configStore: store, registry, registryOwnership: 'borrowed' });
    closeables.push(host, registry);
    const observer: PluginAdminContext = {
      principalId: 'observer',
      grants: ['plugins.observe'],
      transport: 'http',
    };
    const initial = await host.pluginAdminService.execute({ type: 'snapshot.get' }, observer);
    if (!initial.ok || !('watermark' in initial.data)) throw new Error('snapshot unavailable');
    const subscription = await host.pluginAdminService.subscribe(
      { afterCursor: initial.data.watermark, capacity: 1 },
      observer,
    );

    const disabled = await registry.disable('test.server');
    if (!disabled.accepted) throw new Error('disable conflict');
    await disabled.operation.wait();
    const enabled = await registry.enable('test.server');
    if (!enabled.accepted) throw new Error('enable conflict');
    await enabled.operation.wait();

    const gap = await subscription.next();
    expect(gap.done).toBe(false);
    if (gap.done) throw new Error('gap unavailable');
    expect(gap.value.type).toBe('gap');
    if (gap.value.type !== 'gap') throw new Error('gap unavailable');
    expect(typeof gap.value.watermark).toBe('number');
    const resnapshot = await host.pluginAdminService.execute({ type: 'snapshot.get' }, observer);
    if (!resnapshot.ok || !('watermark' in resnapshot.data)) {
      throw new Error('resnapshot unavailable');
    }
    expect(typeof resnapshot.data.watermark).toBe('number');
    expect(resnapshot.data.watermark >= gap.value.watermark).toBe(true);
    await subscription.return();

    const revoked = await host.pluginAdminService.subscribe(
      { afterCursor: resnapshot.data.watermark, capacity: 2 },
      observer,
    );
    const nextConfig = await store.getConfig();
    nextConfig.management!.principals = [];
    await store.updateConfig(nextConfig);
    await expect(revoked.next()).rejects.toThrow();

    nextConfig.management!.principals = [{ id: 'observer', token: 'observer-token', grants: ['plugins.observe'] }];
    await store.updateConfig(nextConfig);
    const replacement = await host.pluginAdminService.subscribe({}, observer);
    await replacement.return();
  });
});

class MemoryConfigStore implements ConfigStore {
  constructor(private config: ServerConfig = {}) {}
  async getConfig() {
    return structuredClone(this.config);
  }
  async updateConfig(config: ServerConfig) {
    this.config = structuredClone(config);
  }
  async addProvider(provider: ProviderConfig) {
    this.config.providers = [...(this.config.providers ?? []), provider];
  }
  async updateProvider(id: string, provider: ProviderConfig) {
    if (!(this.config.providers ?? []).some((entry) => entry.id === id)) return false;
    this.config.providers = (this.config.providers ?? []).map((entry) => (entry.id === id ? provider : entry));
    return true;
  }
  async removeProvider(id: string) {
    const found = (this.config.providers ?? []).some((entry) => entry.id === id);
    this.config.providers = (this.config.providers ?? []).filter((entry) => entry.id !== id);
    return found;
  }
  async addGroup(group: GroupConfig) {
    this.config.groups = [...(this.config.groups ?? []), group];
  }
  async updateGroup(id: string, group: GroupConfig) {
    if (!(this.config.groups ?? []).some((entry) => entry.id === id)) return false;
    this.config.groups = (this.config.groups ?? []).map((entry) => (entry.id === id ? group : entry));
    return true;
  }
  async removeGroup(id: string) {
    const found = (this.config.groups ?? []).some((entry) => entry.id === id);
    this.config.groups = (this.config.groups ?? []).filter((entry) => entry.id !== id);
    return found;
  }
  async addEndpoint(endpoint: any) {
    this.config.endpoints = [...(this.config.endpoints ?? []), endpoint];
  }
  async removeEndpoint(use: string) {
    const found = (this.config.endpoints ?? []).some((entry) => entry.use === use);
    this.config.endpoints = (this.config.endpoints ?? []).filter((entry) => entry.use !== use);
    return found;
  }
}

async function pluginRegistry(): Promise<PluginRegistry> {
  const root = mkdtempSync(join(tmpdir(), 'synax-server-plugin-'));
  roots.push(root);
  const registry = new PluginRegistry({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `synax-server:${crypto.randomUUID()}`,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('test'),
    }),
  });
  await registry.start();
  const registered = await registry.register(serverPlugin(), { enabled: true });
  if (!registered.accepted) throw new Error('registration rejected');
  await registered.operation.wait();
  return registry;
}

function serverPlugin(): DeclarativePlugin {
  return {
    manifest: {
      manifestVersion: 1,
      id: 'test.server',
      name: 'Server Test',
      version: '1.0.0',
      runtime: { main: 'inline' },
      contributes: { endpoint: { id: 'echo', executable: true } },
    },
    setup(ctx) {
      ctx.bind({
        type: 'endpoint',
        id: 'echo',
        factory: (options, host: SynaxContributionHostContext<any>) => {
          host.defer(() => {
            endpointCleanupCount++;
            if ((options as { failCleanup?: boolean }).failCleanup) throw new Error('forced endpoint cleanup failure');
          }, 'endpoint-test-cleanup');
          return {
            basePath: '/echo',
            registerRoutes(app: EndpointRouter) {
              app.get('/ping', (c) => c.json({ ok: true }));
            },
          };
        },
      });
    },
  };
}

function action(host: Awaited<ReturnType<typeof createServer>>, body: unknown) {
  return host.app.request(
    '/api/plugins/actions',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    { remoteAddress: '127.0.0.1' },
  );
}

function operationResult(revision: number) {
  return {
    id: `epoch:${revision}`,
    managerEpoch: 'epoch',
    affectedPluginIds: [],
    status: 'succeeded' as const,
    desiredRevision: revision,
    targetGenerations: {},
  };
}

function controlledDeliveries() {
  const queued: unknown[] = [];
  const waiters: Array<(result: IteratorResult<any>) => void> = [];
  let closed = false;
  return {
    subscription: {
      next() {
        if (queued.length > 0) return Promise.resolve({ done: false, value: queued.shift() });
        if (closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise<IteratorResult<any>>((resolve) => waiters.push(resolve));
      },
      return() {
        closed = true;
        for (const resolve of waiters.splice(0)) resolve({ done: true, value: undefined });
        return Promise.resolve({ done: true, value: undefined });
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    },
    push(value: unknown) {
      const waiter = waiters.shift();
      if (waiter) waiter({ done: false, value });
      else queued.push(value);
    },
  };
}

async function expectEventually<T>(read: () => Promise<T>, expected: T): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await read()) === expected) return;
    await Bun.sleep(5);
  }
  expect(await read()).toBe(expected);
}

test('diagnostics are management-only, apply member authorization, and mark missing or evicted evidence', async () => {
  const registry = await pluginRegistry();
  const config = new MemoryConfigStore({
    appName: 'synax-test-' + crypto.randomUUID(),
    groups: [
      {
        id: 'chat',
        members: [
          { provider: 'p', model: 'hidden' },
          { provider: 'p', model: 'allowed' },
        ],
      },
    ],
    authorization: { groups: { chat: { models: { hidden: { callerIds: ['internal'] } } } } },
    telemetry: { maxEvents: 4 },
  });
  const host = await createServer({ configStore: config, registry, registryOwnership: 'borrowed' });
  closeables.push(host, registry);
  const path = '/api/diagnostics';
  const get = (query = '') => host.app.request('http://localhost' + path + query, {}, { remoteAddress: '127.0.0.1' });
  expect((await host.app.request('http://localhost' + path, {}, { remoteAddress: '192.0.2.1' })).status).toBe(403);
  expect((await get('?limit=0')).status).toBe(400);
  for (let i = 0; i < 5; i++)
    host.telemetryStore.append({
      type: 'request:end',
      timestamp: i,
      groupId: 'chat',
      requestedModel: 'chat',
      requestId: 'old' + i,
      errorMessage: 'do not expose',
    });
  const cost = await host.app.request('http://localhost/api/costs?by=group', {}, { remoteAddress: '127.0.0.1' });
  const costs = await cost.json();
  expect(costs.success).toBe(true);
  expect(costsSchema.parse(costs.data)).toEqual(costs.data);
  expect(costs.data.rows[0]).toMatchObject({ requests: 4, partial: true, estimatedUsd: null });
  const result = await get('?limit=1');
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toContain('no-store');
  const body = await result.json();
  expect(body.success).toBe(true);
  expect(diagnosticsSchema.parse(body.data)).toEqual(body.data);
  expect(body.data.requests[0]).toMatchObject({ id: 'old4', incomplete: true, attempts: null });
  expect(body.data.coverage.isPartial).toBe(true);
  expect(body.data.members.map((m: any) => m.model)).toEqual(['allowed']);
  expect(JSON.stringify(body)).not.toMatch(/hidden|do not expose/);
  expect((await (await get('?requestId=old0')).json()).data.requests).toEqual([]);
});

test('Hono checks validate management, caller, confirmation and fixed input with no secret echo', async () => {
  const registry = await pluginRegistry();
  const configStore = new MemoryConfigStore({
    appName: 'synax-check-' + crypto.randomUUID(),
    groups: [{ id: 'dev', members: [{ provider: 'p', model: 'm' }] }],
    caller: { trustHeaders: true },
    authorization: { groups: { dev: { callerIds: ['dev'] } } },
  });
  const host = await createServer({ registry, configStore, registryOwnership: 'borrowed' });
  closeables.push(host, registry);
  let n = 0;
  await host.synax.addProvider({
    id: 'p',
    name: 'p',
    language: {
      async models() {
        return [];
      },
      async *stream() {},
      async generate(r) {
        n++;
        expect(r.maxOutputTokens).toBe(64);
        expect(r.model).toBe('m');
        return {
          model: 'm',
          id: 'ok',
          created: 0,
          choices: [
            {
              index: 0,
              finishReason: 'stop',
              message: { role: 'assistant', content: [{ type: 'text', text: 'private output' }] },
            },
          ],
        };
      },
    },
  });
  const headers = { 'content-type': 'application/json', 'x-synax-authenticated-caller': 'dev' };
  const { revision } = (
    await (
      await host.app.request('http://localhost/api/diagnostics', { headers }, { remoteAddress: '127.0.0.1' })
    ).json()
  ).data.members[0];
  const input = { group: 'dev', provider: 'p', model: 'm', kind: 'basic', revision, confirmed: true };
  const send = (body: object, remoteAddress = '127.0.0.1', caller = 'dev') =>
    host.app.request(
      'http://localhost/api/checks',
      { method: 'POST', headers: { ...headers, 'x-synax-authenticated-caller': caller }, body: JSON.stringify(body) },
      { remoteAddress },
    );
  expect((await send(input, '192.0.2.1')).status).toBe(403);
  expect((await send({ ...input, prompt: 'custom' })).status).toBe(400);
  expect((await send({ ...input, revision: 'x'.repeat(8193) })).status).toBe(400);
  expect((await (await send(input, '127.0.0.1', 'other')).json()).data.status).toBe('unavailable');
  expect((await (await send({ ...input, confirmed: false })).json()).data.status).toBe('confirmation_required');
  expect(n).toBe(0);
  const res = await send(input);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const reply = await res.json();
  expect(reply.success).toBe(true);
  expect(checkResult.parse(reply.data).status).toBe('passed');
  expect(JSON.stringify(reply)).not.toContain('private');
  expect(n).toBe(1);
});
