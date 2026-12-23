import { afterEach, describe, expect, test } from 'bun:test';
import {
  HttpPluginAdminClient,
  type PluginAdminContext,
  type PluginAdminEventDelivery,
  type PluginAdminService,
} from '@synax-ai/sdk';
import { pluginAdminClient } from '../../cli/src/server-api';
import { SynaxWebClient } from '../../web/src/api';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FileConfigStore } from '../src/config-store';
import { createServer } from '../src/server';

const roots: string[] = [];
const hosts: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.allSettled(hosts.splice(0).map((host) => host.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('plugin administration adapter conformance', () => {
  test('direct, HTTP, CLI, Web, and agent adapters preserve the same authorized snapshot DTO', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synax-adapters-'));
    roots.push(root);
    const host = await createServer({ configStore: new FileConfigStore(join(root, 'synax.json')) });
    hosts.push(host);
    const trusted: PluginAdminContext = {
      principalId: 'local',
      grants: ['plugins.inspect', 'plugins.observe', 'plugins.manage'],
      transport: 'direct',
    };
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
      host.app.request(String(input), init, { remoteAddress: '127.0.0.1' })) as typeof fetch;

    const direct = await host.pluginAdminService.execute({ type: 'snapshot.get' }, trusted);
    const http = await (
      await host.app.request(
        '/api/plugins/actions',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"type":"snapshot.get"}' },
        { remoteAddress: '127.0.0.1' },
      )
    ).json();
    const cli = await pluginAdminClient({ server: 'http://synax.local', fetchImpl }).execute({ type: 'snapshot.get' });
    const web = await new SynaxWebClient({ baseUrl: 'http://synax.local', fetchImpl }).pluginAction({
      type: 'snapshot.get',
    });
    const agent = await new HttpPluginAdminClient({
      baseUrl: 'http://synax.local',
      fetchImpl,
      transport: 'agent',
    }).execute({ type: 'snapshot.get' });

    expect(http).toEqual(direct);
    expect(cli).toEqual(direct);
    expect(web).toEqual(direct);
    expect(agent).toEqual(direct);
    expect(structuredClone(direct)).toEqual(direct);
  });

  test('direct, HTTP, CLI, Web, and agent adapters preserve operation, conflict, and error semantics', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synax-adapter-semantics-'));
    roots.push(root);
    const store = new FileConfigStore(join(root, 'synax.json'));
    await store.updateConfig({ appName: `synax-adapters-${crypto.randomUUID()}` });
    const host = await createServer({ configStore: store });
    hosts.push(host);
    const trusted: PluginAdminContext = {
      principalId: 'local',
      grants: ['plugins.inspect', 'plugins.observe', 'plugins.manage'],
      transport: 'direct',
    };
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
      host.app.request(String(input), init, { remoteAddress: '127.0.0.1' })) as typeof fetch;
    const clients = [
      { execute: (action: any) => host.pluginAdminService.execute(action, trusted) },
      new HttpPluginAdminClient({ baseUrl: 'http://synax.local', fetchImpl, transport: 'http' }),
      pluginAdminClient({ server: 'http://synax.local', fetchImpl }),
      { execute: (action: any) => new SynaxWebClient({ baseUrl: 'http://synax.local', fetchImpl }).pluginAction(action) },
      new HttpPluginAdminClient({ baseUrl: 'http://synax.local', fetchImpl, transport: 'agent' }),
    ];

    const installed = await clients[0]!.execute({
      type: 'plugin.install',
      source: `file:${join(import.meta.dir, '../../core/test/fixtures/mock-plugin')}`,
      enabled: true,
    });
    if (!installed.ok || !('operationId' in installed.data)) throw new Error('fixture install failed');
    const waits = await Promise.all(
      clients.map((client) =>
        client.execute({ type: 'operation.wait', operationId: installed.data.operationId, timeoutMs: 5_000 }),
      ),
    );
    for (const result of waits.slice(1)) expect(result).toEqual(waits[0]);
    expect(waits[0]).toMatchObject({ ok: true, data: { status: 'succeeded' } });

    const conflicts = await Promise.all(
      clients.map((client) =>
        client.execute({ type: 'plugin.disable', pluginId: '@test/mock-plugin', expectedRevision: 0 }),
      ),
    );
    for (const result of conflicts.slice(1)) expect(result).toEqual(conflicts[0]);
    expect(conflicts[0]).toMatchObject({ ok: true, data: { accepted: false, conflict: expect.any(Object) } });

    const invalid = await Promise.all(
      clients.map((client) => client.execute({ type: 'plugin.disable', pluginId: '../invalid' })),
    );
    for (const result of invalid.slice(1)) expect(result).toEqual(invalid[0]);

    const missing = await Promise.all(
      clients.map((client) => client.execute({ type: 'plugin.disable', pluginId: 'test.missing', expectedRevision: 0 })),
    );
    for (const result of missing.slice(1)) expect(result).toEqual(missing[0]);
    expect(JSON.parse(JSON.stringify({ waits, conflicts, invalid, missing }))).toEqual({ waits, conflicts, invalid, missing });
  });

  test('HTTP security, JSON, action, and subscription query failures use the PluginAdminResult envelope', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synax-adapter-errors-'));
    roots.push(root);
    const store = new FileConfigStore(join(root, 'synax.json'));
    await store.updateConfig({
      appName: `synax-adapter-errors-${crypto.randomUUID()}`,
      management: { allowRemote: true, authToken: 'operator-token' },
    });
    const host = await createServer({ configStore: store });
    hosts.push(host);

    const responses = [
      await host.app.request(
        'http://synax.example/api/plugins/actions',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' },
        { remoteAddress: '203.0.113.4' },
      ),
      await host.app.request(
        '/api/plugins/actions',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' },
        { remoteAddress: '127.0.0.1' },
      ),
      await host.app.request(
        '/api/plugins/actions',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"type":"plugin.unknown"}' },
        { remoteAddress: '127.0.0.1' },
      ),
      await host.app.request('/api/plugins/events?capacity=0', {}, { remoteAddress: '127.0.0.1' }),
    ];
    const payloads = await Promise.all(responses.map((response) => response.json()));

    expect(responses.map((response) => response.status)).toEqual([403, 400, 400, 400]);
    expect(payloads).toEqual([
      expect.objectContaining({ ok: false, action: 'unknown', error: expect.objectContaining({ code: 'transport_security' }) }),
      expect.objectContaining({ ok: false, action: 'unknown', error: expect.objectContaining({ code: 'invalid_request' }) }),
      expect.objectContaining({ ok: false, action: 'unknown', error: expect.objectContaining({ code: 'invalid_request' }) }),
      expect.objectContaining({ ok: false, action: 'subscription.open', error: expect.objectContaining({ code: 'invalid_request' }) }),
    ]);
  });

  test('HTTP SSE reads one subscription delivery per consumer pull and releases it on cancel', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synax-adapter-sse-'));
    roots.push(root);
    const deliveries: PluginAdminEventDelivery[] = [
      { type: 'gap', afterCursor: 0, watermark: 1 },
      { type: 'gap', afterCursor: 1, watermark: 2 },
    ];
    let nextCalls = 0;
    let returnCalls = 0;
    const service: PluginAdminService = {
      async execute(action) {
        return {
          ok: false,
          action: action.type,
          error: { code: 'not_found', message: 'unused', retryable: false },
        };
      },
      async subscribe() {
        return {
          async next() {
            nextCalls++;
            const value = deliveries.shift();
            return value ? { done: false, value } : { done: true, value: undefined };
          },
          async return() {
            returnCalls++;
            return { done: true, value: undefined };
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      },
    };
    const host = await createServer({
      configStore: new FileConfigStore(join(root, 'synax.json')),
      pluginAdminService: service,
    });
    hosts.push(host);

    const response = await host.app.request('/api/plugins/events', {}, { remoteAddress: '127.0.0.1' });
    const reader = response.body!.getReader();
    expect(nextCalls).toBe(0);
    expect((await reader.read()).done).toBe(false);
    expect(nextCalls).toBe(1);
    await Bun.sleep(0);
    expect(nextCalls).toBe(1);
    expect((await reader.read()).done).toBe(false);
    expect(nextCalls).toBe(2);
    await reader.cancel();
    expect(returnCalls).toBe(1);
  });
});
