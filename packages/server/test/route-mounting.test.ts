import { afterEach, expect, test } from 'bun:test';
import { MemoryPluginSecretsBackend, PluginRegistry, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import type { EndpointRouter } from '@synax-ai/sdk';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, FileConfigStore, type EndpointConfig } from '../src/index';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(
  endpoints: EndpointConfig[],
  kind: 'endpoint' | 'api' = 'endpoint',
  apis: EndpointConfig[] = [],
) {
  const root = mkdtempSync(join(tmpdir(), 'synax-route-mounting-'));
  const domain = createMemoryPluginRuntimeDomain({
    root,
    runtimeDomainId: `mounting:${crypto.randomUUID()}`,
    secretsBackend: new MemoryPluginSecretsBackend('test'),
  });
  const registry = new PluginRegistry({ domain });
  const released: string[] = [];
  const logs: string[] = [];
  const adminFallbacks: string[] = [];
  const logger = {
    debug() {},
    info() {},
    error() {},
    warn(message: string) {
      logs.push(message);
    },
    scope() {
      return this;
    },
    withContext() {
      return this;
    },
  };
  cleanups.push(async () => {
    await registry.close();
    rmSync(root, { recursive: true, force: true });
  });
  await registry.start();
  const registered = await registry.register(
    {
      manifest: {
        manifestVersion: 1,
        id: 'test.mounting',
        name: 'Mounting fixture',
        version: '1.0.0',
        runtime: { main: 'inline' },
        contributes: Object.fromEntries(
          ['endpoint', 'api'].map((type) => [
            type,
            ['first', 'second'].map((id) => ({ id: type === 'api' ? `api-${id}` : id, executable: true })),
          ]),
        ),
      },
      setup(ctx) {
        for (const type of ['endpoint', 'api'] as const)
          for (const id of ['first', 'second'])
            ctx.bind({
              type,
              id: type === 'api' ? `api-${id}` : id,
              factory(_options, host) {
                host.defer(() => {
                  released.push(id);
                });
                return {
                  basePath: '/default',
                  registerRoutes(app: EndpointRouter) {
                    app.get('/', (c) => c.json({ owner: id, path: c.req.path }));
                    app.get('/api/plugins/custom', (c) => {
                      adminFallbacks.push(c.req.path);
                      return c.json({ owner: id });
                    });
                    app.post('/api/plugins/catalog', (c) => {
                      adminFallbacks.push(c.req.path);
                      return c.json({ owner: id });
                    });
                    app.post('/api/models', (c) => {
                      adminFallbacks.push(c.req.path);
                      return c.json({ owner: id });
                    });
                    app.post('/v1/messages', async (c) =>
                      c.json({ owner: id, path: c.req.path, query: c.req.query('q'), body: await c.req.json() }),
                    );
                  },
                };
              },
            });
      },
    },
    { enabled: true },
  );
  if (!registered.accepted) throw new Error('fixture registration rejected');
  expect((await registered.operation.wait()).status).toBe('succeeded');
  const store = new FileConfigStore(join(root, 'synax.json'));
  await store.updateConfig({
    appName: `synax-mounting-${crypto.randomUUID()}`,
    api: apis.map((entry) => ({ ...entry, use: entry.use.replace('test.mounting/', 'test.mounting/api-') })),
    [kind === 'api' ? 'api' : 'endpoints']:
      kind === 'api'
        ? endpoints.map((entry) => ({ ...entry, use: entry.use.replace('test.mounting/', 'test.mounting/api-') }))
        : endpoints,
  });
  const host = await createServer({ configStore: store, registry, registryOwnership: 'borrowed', logger });
  cleanups.push(() => host.close());
  return { host, registry, domain, store, released, logs, adminFallbacks };
}

test('completed bootstrap restores the first route before serving, without waiting for the periodic sweep', async () => {
  const f = await fixture([{ use: 'test.mounting/first', basePath: '/ready' }]);
  const before = await f.store.getConfig();
  await f.host.close();
  await f.registry.close();
  const registry = new PluginRegistry({ domain: f.domain, managerOptions: { reconcileIntervalMs: 0 } });
  const restarted = await createServer({ configStore: f.store, registry, registryOwnership: 'owned' });
  cleanups.push(() => restarted.close());
  const response = await restarted.app.request('/ready');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ owner: 'first' });
  expect(await f.store.getConfig()).toEqual(before);
});

test('Endpoint and API contributions share ownership of the final canonical URL prefix', async () => {
  const f = await fixture([{ use: 'test.mounting/first', basePath: '/api/tools/' }], 'endpoint', [
    { use: 'test.mounting/second', basePath: '/tools' },
  ]);
  expect(await (await f.host.app.request('/api/tools', {}, { remoteAddress: '127.0.0.1' })).json()).toEqual({
    owner: 'first',
    path: '/',
  });
  expect(f.logs.some((message) => /route.*conflict/i.test(message))).toBe(true);
  expect(f.released).toEqual(['second']);
});

test('management rejects an Endpoint whose final prefix belongs to an API plugin', async () => {
  const f = await fixture([], 'endpoint', [{ use: 'test.mounting/first', basePath: '/tools/' }]);
  const response = await f.host.app.request(
    '/api/endpoints',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ use: 'test.mounting/second', basePath: '/api/tools' }),
    },
    { remoteAddress: '127.0.0.1' },
  );
  expect(response.status).toBe(409);
  expect((await f.store.getConfig()).endpoints).toHaveLength(0);
});

for (const storeMode of ['file', 'custom'] as const)
  test(`concurrent management additions cannot both claim one canonical prefix (${storeMode})`, async () => {
    const f = await fixture([]);
    const add = f.store.addEndpoint.bind(f.store);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    f.store.addEndpoint = async (endpoint) => {
      if (++calls === 1) {
        entered();
        await gate;
      }
      if (storeMode === 'file') await add(endpoint);
      else {
        const current = await f.store.getConfig();
        await f.store.updateConfig({ ...current, endpoints: [...(current.endpoints ?? []), endpoint] });
      }
    };
    const request = (id: string, path: string) =>
      f.host.app.request(
        '/api/endpoints',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ use: `test.mounting/${id}`, basePath: path }),
        },
        { remoteAddress: '127.0.0.1' },
      );
    const first = request('first', '/race');
    await started;
    const second = request('second', '/race/');
    await Bun.sleep(10);
    release();
    expect((await Promise.all([first, second])).map((response) => response.status).sort()).toEqual([200, 409]);
    expect((await f.store.getConfig()).endpoints).toHaveLength(1);
  });

for (const [method, path] of [
  ['GET', '/api/plugins/custom'],
  ['POST', '/api/plugins/catalog'],
] as const) {
  test(`root fallback cannot claim reserved plugin administration ${method} ${path}`, async () => {
    const f = await fixture([{ use: 'test.mounting/first', basePath: '/' }]);
    const response = await f.host.app.request(path, { method }, { remoteAddress: '203.0.113.4' });
    expect([403, 404]).toContain(response.status);
    expect(f.adminFallbacks).toHaveLength(0);
    const local = await f.host.app.request(path, { method }, { remoteAddress: '127.0.0.1' });
    expect(local.status).toBe(404);
    expect(f.adminFallbacks).toHaveLength(0);
  });
}

test('public discovery exemption does not let a root plugin accept anonymous writes', async () => {
  const f = await fixture([{ use: 'test.mounting/first', basePath: '/' }]);
  expect((await f.host.app.request('/api/models', { method: 'POST' }, { remoteAddress: '203.0.113.4' })).status).toBe(
    403,
  );
  expect(f.adminFallbacks).toHaveLength(0);
  expect((await f.host.app.request('/api/models', {}, { remoteAddress: '203.0.113.4' })).status).toBe(200);
});

test('failed endpoint admission does not poison the Host queue', async () => {
  const f = await fixture([]);
  const invoke = (body: string) =>
    f.host.app.request(
      '/api/endpoints',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      },
      { remoteAddress: '127.0.0.1' },
    );
  expect((await invoke('{')).status).toBe(500);
  expect((await invoke(JSON.stringify({ use: 'test.mounting/first', basePath: '/after-failure' }))).status).toBe(200);
});

for (const kind of ['endpoint', 'api'] as const)
  test(`default ${kind} paths are resolved from the live contribution, never guessed as root`, async () => {
    const f = await fixture([{ use: 'test.mounting/first' }], kind);
    const invoke = (basePath: string) =>
      f.host.app.request(
        '/api/endpoints',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ use: 'test.mounting/second', basePath }),
        },
        { remoteAddress: '127.0.0.1' },
      );
    expect((await invoke(kind === 'api' ? '/api/default/' : '/default/')).status).toBe(409);
    expect((await invoke('/')).status).toBe(200);
  });

for (const basePath of ['/', '/prefix/', '/nested/endpoint', '/nested/endpoint///']) {
  test(`public Server rebases ${basePath} without losing route, query or body`, async () => {
    const f = await fixture([{ use: 'test.mounting/first', basePath }]);
    const prefix = basePath.replace(/\/+$/, '');
    const response = await f.host.app.request(`${prefix}/v1/messages?q=preserved`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"value":42}',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      owner: 'first',
      path: '/v1/messages',
      query: 'preserved',
      body: { value: 42 },
    });
    expect((await f.host.app.request(prefix || '/')).status).toBe(200);
    if (prefix) expect((await f.host.app.request(`${prefix}ish/v1/messages`, { method: 'POST' })).status).toBe(404);
    const denied = await f.host.app.request('/api/config', {}, { remoteAddress: '203.0.113.4' });
    expect(denied.status).toBe(403);
  });
}

for (const secondPath of ['/shared', '/shared/']) {
  test(`different Endpoint owners conflict at canonical path ${secondPath} without replacing or revoking the first`, async () => {
    const f = await fixture([
      { use: 'test.mounting/first', basePath: '/shared' },
      { use: 'test.mounting/second', basePath: secondPath },
    ]);
    expect(await (await f.host.app.request('/shared')).json()).toEqual({ owner: 'first', path: '/' });
    expect(f.logs.some((message) => /route.*conflict/i.test(message))).toBe(true);
    expect(f.released).toEqual(['second']);
    const removed = await f.host.app.request(
      `/api/endpoints/${encodeURIComponent('test.mounting/second')}`,
      { method: 'DELETE' },
      { remoteAddress: '127.0.0.1' },
    );
    expect(removed.status).toBe(200);
    expect((await f.host.app.request('/shared')).status).toBe(200);
  });
}

test('a same-owner refresh replaces its route target and revocation still tombstones it', async () => {
  const f = await fixture([{ use: 'test.mounting/first', basePath: '/reload/' }]);
  expect((await f.host.app.request('/reload')).status).toBe(200);
  const refresh = await f.registry.refresh('test.mounting');
  if (!refresh.accepted) throw new Error('refresh rejected');
  await refresh.operation.wait();
  for (let i = 0; i < 30 && (await f.host.app.request('/reload')).status !== 200; i++) await Bun.sleep(1);
  expect(await (await f.host.app.request('/reload')).json()).toEqual({ owner: 'first', path: '/' });
  expect(f.released).toEqual(['first']);
  const disable = await f.registry.disable('test.mounting');
  if (!disable.accepted) throw new Error('disable rejected');
  await disable.operation.wait();
  expect((await f.host.app.request('/reload')).status).toBe(410);
});

test('management rejects a conflicting canonical basePath before persisting a new endpoint', async () => {
  const f = await fixture([{ use: 'test.mounting/first', basePath: '/shared/' }]);
  const response = await f.host.app.request(
    '/api/endpoints',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ use: 'test.mounting/second', basePath: '/shared' }),
    },
    { remoteAddress: '127.0.0.1' },
  );
  expect(response.status).toBe(409);
  expect((await f.store.getConfig()).endpoints).toHaveLength(1);
  expect((await f.host.app.request('/shared')).status).toBe(200);
});

for (const parent of ['/', '/parent']) {
  for (const reverse of [false, true]) {
    test(`more specific nested slot wins over ${parent} regardless of registration order (${reverse})`, async () => {
      const nested = `${parent === '/' ? '' : parent}/nested`;
      const endpoints = [
        { use: 'test.mounting/first', basePath: parent },
        { use: 'test.mounting/second', basePath: nested },
      ];
      const f = await fixture(reverse ? endpoints.reverse() : endpoints);
      const nestedResponse = await f.host.app.request(nested);
      expect(nestedResponse.status).toBe(200);
      expect(await nestedResponse.json()).toEqual({ owner: 'second', path: '/' });
      expect(await (await f.host.app.request(parent)).json()).toEqual({ owner: 'first', path: '/' });
      expect((await f.host.app.request(`${nested}/missing`)).status).toBe(404);
      const removed = await f.host.app.request(
        `/api/endpoints/${encodeURIComponent('test.mounting/second')}`,
        { method: 'DELETE' },
        { remoteAddress: '127.0.0.1' },
      );
      expect(removed.status).toBe(200);
      expect((await f.host.app.request(nested)).status).toBe(410);
      expect((await f.host.app.request(parent)).status).toBe(200);
    });
  }
}

test('new endpoint topology remains pending restart after a plugin refresh', async () => {
  const f = await fixture([{ use: 'test.mounting/first', basePath: '/existing' }]);
  const response = await f.host.app.request(
    '/api/endpoints',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ use: 'test.mounting/second', basePath: '/new/' }),
    },
    { remoteAddress: '127.0.0.1' },
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ data: { pendingRestart: { state: 'pending_restart' } } });
  const refresh = await f.registry.refresh('test.mounting');
  if (!refresh.accepted) throw new Error('refresh rejected');
  await refresh.operation.wait();
  for (let i = 0; i < 30 && (await f.host.app.request('/existing')).status !== 200; i++) await Bun.sleep(1);
  expect((await f.host.app.request('/existing')).status).toBe(200);
  expect((await f.host.app.request('/new')).status).toBe(404);
});

for (const basePath of ['/', '/tools/']) {
  test(`API plugins use the same canonical slot and rebase rules under /api${basePath}`, async () => {
    const f = await fixture([{ use: 'test.mounting/first', basePath }], 'api');
    const prefix = `/api${basePath.replace(/\/+$/, '')}`;
    const response = await f.host.app.request(
      `${prefix}/v1/messages?q=api`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"value":42}',
      },
      { remoteAddress: '127.0.0.1' },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ owner: 'first', path: '/v1/messages', query: 'api', body: { value: 42 } });
  });
}
