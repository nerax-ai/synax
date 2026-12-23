import { describe, expect, test } from 'bun:test';
import { HttpPluginAdminClient } from '../src/common/plugin-admin-client';
import {
  decodePluginAdminAction,
  decodePluginAdminResult,
  parseSynaxContributionReference,
  parseSynaxPluginId,
  type PluginAdminAction,
  type PluginAdminDescriptor,
  type PluginAdminResult,
} from '../src/common';

describe('plugin administration SDK contract', () => {
  test('requires canonical scoped plugin and contribution references', () => {
    expect(parseSynaxContributionReference('@synax-ai/provider-openai/main')).toEqual({
      pluginId: '@synax-ai/provider-openai',
      contributionId: 'main',
      canonicalId: '@synax-ai/provider-openai/main',
    });
    expect(parseSynaxContributionReference('provider.openai/main')).toEqual({
      pluginId: 'provider.openai',
      contributionId: 'main',
      canonicalId: 'provider.openai/main',
    });
    for (const invalid of ['main', '/main', 'provider/', '../provider/main', 'provider/bad/id']) {
      expect(() => parseSynaxContributionReference(invalid)).toThrow('canonical');
    }
    expect(parseSynaxPluginId('@synax-ai/provider-openai')).toBe('@synax-ai/provider-openai');
    for (const invalid of ['', '../provider', 'provider/main', 'provider:main']) {
      expect(() => parseSynaxPluginId(invalid)).toThrow('canonical');
    }
  });

  test('round-trips action, result, snapshot, descriptor, operation, event, lock, and error DTOs', () => {
    const values: unknown[] = [
      { type: 'plugin.configure', pluginId: 'provider.openai', configuration: { region: 'us' }, expectedRevision: 2 },
      {
        ok: true,
        action: 'snapshot.get',
        data: { managerEpoch: 'epoch', desiredRevision: 2, watermark: 3, plugins: {} },
      } satisfies PluginAdminResult,
      {
        pluginId: 'provider.openai',
        contributionId: 'main',
        canonicalId: 'provider.openai/main',
        type: 'provider',
        executable: true,
        metadata: { category: 'language' },
        pluginState: 'active',
        resolvable: true,
      } satisfies PluginAdminDescriptor,
      {
        id: 'epoch:1',
        managerEpoch: 'epoch',
        affectedPluginIds: ['provider.openai'],
        status: 'succeeded',
        desiredRevision: 2,
        targetGenerations: { 'provider.openai': 1 },
      },
      { type: 'event', cursor: 3, value: { kind: 'state', managerEpoch: 'epoch', desiredRevision: 2, affectedPluginIds: [] } },
      { lockfileVersion: 1, revision: 2, generatedAt: '2026-08-18T00:00:00.000Z', plugins: [] },
      { code: 'forbidden', message: 'denied', retryable: false },
    ];
    for (const value of values) {
      expect(structuredClone(value)).toEqual(value);
      expect(JSON.parse(JSON.stringify(value))).toEqual(value);
    }
  });

  test('decodes every PluginAdminAction variant and rejects malformed runtime input', () => {
    const actions: PluginAdminAction[] = [
      { type: 'plugin.install', source: 'npm:@synax-ai/provider-openai@0.2.0', enabled: true, configuration: { region: 'us' }, expectedRevision: 1 },
      { type: 'plugin.enable', pluginId: '@synax-ai/provider-openai', expectedRevision: 1 },
      { type: 'plugin.disable', pluginId: '@synax-ai/provider-openai' },
      { type: 'plugin.configure', pluginId: '@synax-ai/provider-openai', configuration: { region: 'eu' } },
      { type: 'plugin.refresh', pluginId: '@synax-ai/provider-openai' },
      { type: 'plugin.retry', pluginId: '@synax-ai/provider-openai' },
      { type: 'plugin.uninstall', pluginId: '@synax-ai/provider-openai' },
      { type: 'lock.apply', lock: { lockfileVersion: 1, revision: 1, generatedAt: '2026-08-18T00:00:00.000Z', plugins: [] } },
      { type: 'snapshot.get' },
      { type: 'operation.query', operationId: 'epoch:1' },
      { type: 'operation.wait', operationId: 'epoch:1', timeoutMs: 100 },
      { type: 'operation.cancel', operationId: 'epoch:1' },
      { type: 'catalog.list' },
      { type: 'descriptor.list', contributionType: 'provider' },
      { type: 'descriptor.list', contributionType: 'agent.tool' },
      { type: 'source.inspect', source: 'file:/tmp/provider' },
      { type: 'lock.export' },
    ];
    for (const action of actions) expect(decodePluginAdminAction(action)).toEqual(action);

    const invalid: unknown[] = [
      null,
      [],
      {},
      { type: 'plugin.unknown' },
      { type: 'plugin.install' },
      { type: 'plugin.install', source: '', enabled: 'yes' },
      { type: 'plugin.disable', pluginId: '../provider' },
      { type: 'plugin.configure', pluginId: 'provider', configuration: [] },
      { type: 'plugin.refresh', pluginId: 'provider', expectedRevision: -1 },
      { type: 'lock.apply', lock: { lockfileVersion: 2, plugins: [] } },
      { type: 'operation.query', operationId: '' },
      { type: 'operation.wait', operationId: 'epoch:1', timeoutMs: 0 },
    ];
    for (const value of invalid) expect(() => decodePluginAdminAction(value)).toThrow();
  });

  test('decodes success and error envelopes and rejects malformed transport results', () => {
    const success: PluginAdminResult = {
      ok: true,
      action: 'snapshot.get',
      data: { managerEpoch: 'epoch', desiredRevision: 1, watermark: 0, plugins: {} },
    };
    const failure: PluginAdminResult = {
      ok: false,
      action: 'unknown',
      error: { code: 'transport_security', message: 'denied', retryable: false },
    };
    expect(decodePluginAdminResult(success)).toEqual(success);
    expect(decodePluginAdminResult(failure)).toEqual(failure);

    for (const value of [
      null,
      { ok: 'yes', action: 'snapshot.get', data: {} },
      { ok: true, action: 'unknown', data: {} },
      { ok: true, action: 'snapshot.get', data: { managerEpoch: 'epoch' } },
      { ok: false, action: 'unknown', error: { code: 'invalid', message: 'bad', retryable: false } },
      { ok: false, action: 'unknown', error: { code: 'invalid_request', message: 'bad', retryable: 'no' } },
    ]) {
      expect(() => decodePluginAdminResult(value)).toThrow();
    }
  });

  test('decodes catalog results with portable candidate metadata and rejects malformed entries', () => {
    const catalog: PluginAdminResult = {
      ok: true,
      action: 'catalog.list',
      data: [{
        id: '@synax-ai/provider-openai',
        name: 'OpenAI provider',
        version: '0.2.0',
        state: 'not_installed',
        enabled: false,
        candidateFingerprint: 'sha256:catalog-candidate',
        integrity: { sha256: `sha256:${'a'.repeat(64)}` },
        portable: true,
      }],
    };
    expect(decodePluginAdminResult(catalog)).toEqual(catalog);

    const entry = catalog.data[0]!;
    const { candidateFingerprint: _candidateFingerprint, ...withoutCandidateFingerprint } = entry;
    const { portable: _portable, ...withoutPortable } = entry;
    for (const value of [
      withoutCandidateFingerprint,
      withoutPortable,
      { ...entry, candidateFingerprint: '' },
      { ...entry, portable: 'yes' },
      { ...entry, integrity: { sha256: () => 'not JSON' } },
    ]) {
      expect(() => decodePluginAdminResult({ ok: true, action: 'catalog.list', data: [value] })).toThrow();
    }
  });

  test('HTTP client keeps credentials in Authorization and preserves the service result unchanged', async () => {
    const seen: Array<{ url: string; authorization: string | null; body: string | null }> = [];
    const expected: PluginAdminResult = {
      ok: true,
      action: 'snapshot.get',
      data: { managerEpoch: 'epoch', desiredRevision: 1, watermark: 0, plugins: {} },
    };
    const client = new HttpPluginAdminClient({
      baseUrl: 'https://synax.example',
      authToken: 'secret-token',
      transport: 'agent',
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        seen.push({ url: String(input), authorization: headers.get('authorization'), body: String(init?.body ?? '') });
        return Response.json(expected);
      },
    });

    const result = await client.execute({ type: 'snapshot.get' });

    expect(result).toEqual(expected);
    expect(seen[0]).toEqual({
      url: 'https://synax.example/api/plugins/actions',
      authorization: 'Bearer secret-token',
      body: JSON.stringify({ type: 'snapshot.get' }),
    });
    expect(seen[0]!.url).not.toContain('secret-token');
  });

  test('HTTP client rejects a non-conformant PluginAdminResult envelope', async () => {
    const client = new HttpPluginAdminClient({
      baseUrl: 'https://synax.example',
      fetchImpl: async () => Response.json({ success: false, error: 'legacy transport error' }, { status: 403 }),
    });

    await expect(client.execute({ type: 'snapshot.get' })).rejects.toThrow('PluginAdminResult');
  });

  test('HTTP subscription decodes bounded SSE deliveries and closes on return', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"gap","afterCursor":0,"watermark":4}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const client = new HttpPluginAdminClient({
      baseUrl: 'https://synax.example',
      fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const subscription = await client.subscribe({ afterCursor: 0, capacity: 2 });

    expect(await subscription.next()).toEqual({
      done: false,
      value: { type: 'gap', afterCursor: 0, watermark: 4 },
    });
    await subscription.return();
    expect(cancelled).toBe(true);
  });
});
