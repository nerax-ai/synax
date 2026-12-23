import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginRegistry, createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend } from '@nerax-ai/plugin';
import { createServer, FileConfigStore } from '@synax-ai/server';

const root = mkdtempSync(join(tmpdir(), 'synax-packed-server-'));
const registry = new PluginRegistry({
  domain: createMemoryPluginRuntimeDomain({
    root,
    runtimeDomainId: `packed-server:${crypto.randomUUID()}`,
    secretsBackend: new MemoryPluginSecretsBackend('test'),
  }),
});
const warnings = [];
const released = [];
const logger = {
  debug() {},
  info() {},
  error() {},
  warn(message) {
    warnings.push(message);
  },
  scope() {
    return this;
  },
  withContext() {
    return this;
  },
};
let host;
let listener;
try {
  await registry.start();
  const installed = await registry.register(
    {
      manifest: {
        manifestVersion: 1,
        id: 'test.packed-server',
        name: 'Packed Server',
        version: '1.0.0',
        runtime: { main: 'inline' },
        contributes: {
          endpoint: ['root', 'nested', 'conflict'].map((id) => ({ id, executable: true })),
          api: [{ id: 'api-tools', executable: true }],
        },
      },
      setup(ctx) {
        for (const id of ['root', 'nested', 'conflict'])
          ctx.bind({
            type: 'endpoint',
            id,
            factory(_options, context) {
              context.defer(() => {
                released.push(id);
              });
              return {
                basePath: '/',
                registerRoutes(app) {
                  app.get('/api/plugins/custom', (c) => c.json({ unsafeFallback: true }));
                  app.post('/api/plugins/catalog', (c) => c.json({ unsafeFallback: true }));
                  app.post('/v1/messages', async (c) =>
                    c.json({ owner: id, path: c.req.path, query: c.req.query('q'), body: await c.req.json() }),
                  );
                },
              };
            },
          });
        ctx.bind({
          type: 'api',
          id: 'api-tools',
          factory() {
            return {
              basePath: '/tools',
              registerRoutes(app) {
                app.get('/', (c) => c.json({ owner: 'api-tools' }));
              },
            };
          },
        });
      },
    },
    { enabled: true },
  );
  assert(installed.accepted);
  assert.equal((await installed.operation.wait()).status, 'succeeded');
  const store = new FileConfigStore(join(root, 'synax.json'));
  await store.updateConfig({
    appName: `synax-packed-${crypto.randomUUID()}`,
    api: [{ use: 'test.packed-server/api-tools' }],
    endpoints: [
      { use: 'test.packed-server/root', basePath: '/' },
      { use: 'test.packed-server/nested', basePath: '/nested/' },
      { use: 'test.packed-server/conflict', basePath: '/nested' },
    ],
  });
  host = await createServer({ configStore: store, registry, registryOwnership: 'borrowed', logger });
  listener = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, server) {
      return host.app.fetch(request, { remoteAddress: server.requestIP(request)?.address });
    },
  });
  const invoke = async (path) => {
    const response = await fetch(new URL(`${path}/v1/messages?q=kept`, listener.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"value":42}',
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await invoke(''), { owner: 'root', path: '/v1/messages', query: 'kept', body: { value: 42 } });
  assert.deepEqual(await invoke('/nested'), {
    owner: 'nested',
    path: '/v1/messages',
    query: 'kept',
    body: { value: 42 },
  });
  assert(warnings.some((message) => /route.*conflict/i.test(message)));
  assert.deepEqual(released, ['conflict']);
  for (const [method, path] of [
    ['GET', '/api/plugins/custom'],
    ['POST', '/api/plugins/catalog'],
  ]) {
    assert.equal((await fetch(new URL(path, listener.url), { method })).status, 404);
  }
  const apiConflict = await fetch(new URL('/api/endpoints', listener.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ use: 'test.packed-server/conflict', basePath: '/api/tools/' }),
  });
  assert.equal(apiConflict.status, 409);
  assert.equal((await fetch(new URL('/nestedish/v1/messages', listener.url), { method: 'POST' })).status, 404);
  const conflict = await fetch(new URL('/api/endpoints', listener.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ use: 'test.packed-server/conflict', basePath: '/nested/' }),
  });
  assert.equal(conflict.status, 409);
  assert.equal((await store.getConfig()).endpoints.length, 3);
  const refresh = await registry.refresh('test.packed-server');
  assert(refresh.accepted);
  assert.equal((await refresh.operation.wait()).status, 'succeeded');
  for (let i = 0; i < 50 && (await fetch(new URL('/nested/missing', listener.url))).status === 410; i++)
    await Bun.sleep(2);
  assert.equal((await invoke('/nested')).owner, 'nested');
  const disable = await registry.disable('test.packed-server');
  assert(disable.accepted);
  assert.equal((await disable.operation.wait()).status, 'succeeded');
  assert.equal((await fetch(new URL('/nested/v1/messages', listener.url), { method: 'POST' })).status, 410);
  const concurrent = await Promise.all(
    ['one', 'two'].map((id) =>
      fetch(new URL('/api/endpoints', listener.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ use: `test.packed-server/${id}`, basePath: '/pending-race/' }),
      }),
    ),
  );
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 409]);
  assert.equal(
    (await store.getConfig()).endpoints.filter((endpoint) => endpoint.basePath === '/pending-race').length,
    1,
  );
  console.log(
    'packed public Server: loopback paths, cross-kind ownership, concurrent admission, reserved admin namespace, query/body, refresh and revocation passed',
  );
} finally {
  listener?.stop(true);
  await host?.close();
  await registry.close();
  rmSync(root, { recursive: true, force: true });
}
