import { test, expect } from 'bun:test';
import { MemoryPluginSecretsBackend, PluginRegistry, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, FileConfigStore } from '../src/index';

test('management: discovery is staged, local CAS survives restart and guards referenced entries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'models-'));
  const registry = new PluginRegistry({
    domain: createMemoryPluginRuntimeDomain({
      root,
      runtimeDomainId: 'spec:' + crypto.randomUUID(),
      secretsBackend: new MemoryPluginSecretsBackend('test'),
    }),
  });
  await registry.start();
  let calls = 0;
  const installed = await registry.register(
    {
      manifest: {
        manifestVersion: 1,
        id: 'test.models',
        name: 'Discovery',
        version: '1.0.0',
        runtime: { main: 'inline' },
        contributes: { provider: { id: 'fixture', executable: true } },
      },
      setup(ctx) {
        ctx.bind({
          type: 'provider',
          id: 'fixture',
          factory() {
            return {
              id: 'p',
              name: 'p',
              language: {
                async models() {
                  calls++;
                  if (calls > 1) throw Error('private_upstream');
                  return [
                    { id: 'a', name: 'A' },
                    { id: 'b', name: 'B' },
                  ];
                },
                async generate() {
                  throw Error('no inference');
                },
                async *stream() {
                  throw Error('no inference');
                },
              },
            };
          },
        });
      },
    },
    { enabled: true },
  );
  if (!installed.accepted) throw Error('fixture');
  await installed.operation.wait();
  const store = new FileConfigStore(join(root, 'synax.json'));
  await store.updateConfig({
    appName: 'model-' + crypto.randomUUID(),
    providers: [{ id: 'p', use: 'test.models/fixture' }],
    groups: [{ id: 'g', members: [{ provider: 'p', model: 'b' }] }],
  });
  const start = () => createServer({ configStore: store, registry, registryOwnership: 'borrowed' });
  let host = await start();
  const call = async (path: string, method = 'GET', body?: unknown, remoteAddress = '127.0.0.1') => {
    const res = await host.app.request(
      path,
      { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined },
      { remoteAddress },
    );
    return { status: res.status, ...((await res.json()) as any) };
  };
  const path = '/api/providers/p/models',
    discover = '/api/providers/p/discover-models';
  try {
    expect((await call(discover, 'POST', {}, '203.0.113.9')).status).toBe(403);
    const before = (await call(path)).data;
    expect(before.models).toEqual([]);
    expect(calls).toBe(0);
    expect((await call(discover, 'POST')).data).toHaveLength(2);
    expect((await call(path)).data).toEqual(before);
    const b = {
      id: 'b',
      name: 'Local B',
      limits: { context: 6000, output: 256 },
      capabilities: { tools: false },
      modalities: { input: ['text'] },
      cost: { input: 2, output: 4 },
    };
    const put = (models: unknown[], revision = before.revision) => call(path, 'PUT', { revision, models });
    for (const bad of [
      [b, b],
      [{ ...b, capabilities: { attachment: false }, modalities: { input: ['image'] } }],
      [{ ...b, limits: { context: 9, output: 10 } }],
      [{ ...b, cost: { input: -1 } }],
      [{ ...b, apiKey: 'secret' }],
    ])
      expect((await put(bad)).status).toBe(400);
    const saved = await put([b]);
    expect(saved.status).toBe(200);
    expect((await put([b])).status).toBe(409);
    expect((await put([], saved.data.revision)).status).toBe(409);
    const detail = (await call(path + '?model=b')).data;
    expect(detail.models).toEqual([b]);
    expect((await put(detail.models, detail.revision)).status).toBe(409);
    const connection = { id: 'p', use: 'test.models/fixture' };
    expect((await call('/api/providers', 'POST', connection)).status).toBe(409);
    expect((await call('/api/providers/p', 'PUT', { ...connection, models: [] })).status).toBe(409);
    expect((await call('/api/providers/p', 'PUT', connection)).status).toBe(200);
    expect(host.synax.getProvider('p')?.models).toEqual([b]);
    expect((await call('/api/model-catalog?group=g&model=b')).data).toMatchObject([
      { model: { limits: b.limits, capabilities: b.capabilities } },
    ]);
    expect((await call('/api/model-catalog?group=g&model=b')).data[0].model.modalities).toEqual(b.modalities);
    const failure = await call(discover, 'POST');
    expect(failure.status).toBe(502);
    expect(JSON.stringify(failure)).not.toContain('private_upstream');
    await host.close();
    host = await start();
    expect((await call(path)).data.models).toEqual([b]);
    expect(host.synax.getProvider('p')?.models).toEqual([b]);
    expect(calls).toBe(2);
  } finally {
    await host.close();
    await registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});
