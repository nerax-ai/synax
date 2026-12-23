import { afterEach, describe, expect, test } from 'bun:test';
import {
  MemoryPluginSecretsBackend,
  PluginRegistry,
  createMemoryPluginRuntimeDomain,
  type DeclarativePlugin,
} from '@nerax-ai/plugin';
import type { PluginAdminContext, PluginAdminResult } from '@synax-ai/sdk';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SynaxPluginAdminService } from '../src/plugin-admin';

const roots: string[] = [];
const registries: PluginRegistry[] = [];

afterEach(async () => {
  await Promise.allSettled(registries.splice(0).map((registry) => registry.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('SynaxPluginAdminService', () => {
  test('uses three grants and gives read-only agents inspect/observe without mutation or cancellation', async () => {
    const registry = await createRegistry(false);
    const service = new SynaxPluginAdminService({ registry });
    const agent = context('agent', ['plugins.inspect', 'plugins.observe']);

    expect(await service.execute({ type: 'catalog.list' }, agent)).toMatchObject({
      ok: true,
      data: [{
        id: 'test.admin',
        candidateFingerprint: expect.any(String),
        portable: false,
      }],
    });
    expect((await service.execute({ type: 'snapshot.get' }, agent)).ok).toBe(true);
    expect(await service.execute({ type: 'plugin.enable', pluginId: 'test.admin' }, agent)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(await service.execute({ type: 'operation.cancel', operationId: 'forged' }, agent)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  test('projects only public catalog integrity digest metadata to inspectors', async () => {
    const sha256Hex = 'a'.repeat(64);
    const sha256SRI = `sha256-${'b'.repeat(43)}=`;
    const sha512SRI = `sha512-${'c'.repeat(86)}==`;
    const registry = {
      listCatalog: async () => [
        {
          id: 'opaque-string',
          version: '1.0.0',
          manifest: { name: 'Opaque String' },
          candidateFingerprint: 'opaque-string-fingerprint',
          integrity: 'private-access-token',
          portable: true,
        },
        {
          id: 'raw-digest',
          version: '1.0.0',
          manifest: { name: 'Raw Digest' },
          candidateFingerprint: 'raw-fingerprint',
          integrity: `sha256:${sha256Hex}`,
          portable: false,
        },
        {
          id: 'object-digest',
          version: '1.0.0',
          manifest: { name: 'Object Digest' },
          candidateFingerprint: 'object-fingerprint',
          integrity: {
            integrity: sha256Hex,
            sha256: `sha256:${'d'.repeat(64)}`,
            digest: sha256SRI,
            hash: sha512SRI,
            token: 'catalog-secret',
            nested: {
              authorization: 'Bearer nested-secret',
              opaque: 'nested-secret',
              digest: 'sha256-nested-secret',
            },
          },
          portable: true,
        },
        {
          id: 'opaque-digest',
          version: '1.0.0',
          manifest: { name: 'Opaque Digest' },
          candidateFingerprint: 'opaque-fingerprint',
          integrity: {
            integrity: { value: 'opaque-secret' },
            sha256: ['sha256-opaque-secret'],
            digest: 42,
            hash: null,
            custom: 'unrecognized-secret',
          },
          portable: false,
        },
      ],
      snapshot: async () => ({
        plugins: {
          'raw-digest': { state: 'active' },
          'object-digest': { state: 'installed' },
          'opaque-digest': { state: 'not_installed' },
        },
      }),
    } as unknown as PluginRegistry;
    const service = new SynaxPluginAdminService({ registry });

    const result = await service.execute({ type: 'catalog.list' }, context('inspector', ['plugins.inspect']));

    expect(result).toMatchObject({
      ok: true,
      data: [
        { candidateFingerprint: 'opaque-string-fingerprint', portable: true },
        { candidateFingerprint: 'raw-fingerprint', integrity: `sha256:${sha256Hex}`, portable: false },
        {
          candidateFingerprint: 'object-fingerprint',
          integrity: {
            integrity: sha256Hex,
            sha256: `sha256:${'d'.repeat(64)}`,
            digest: sha256SRI,
            hash: sha512SRI,
          },
          portable: true,
        },
        { candidateFingerprint: 'opaque-fingerprint', portable: false },
      ],
    });
    expect((result as { data: Array<{ integrity?: unknown }> }).data[0]?.integrity).toBeUndefined();
    expect((result as { data: Array<{ integrity?: unknown }> }).data[2]?.integrity).toEqual({
      integrity: sha256Hex,
      sha256: `sha256:${'d'.repeat(64)}`,
      digest: sha256SRI,
      hash: sha512SRI,
    });
    expect((result as { data: Array<{ integrity?: unknown }> }).data[3]?.integrity).toBeUndefined();
  });

  test('returns serializable revisions, epochs, operation identity, terminal state, and conflicts', async () => {
    const registry = await createRegistry(false);
    const service = new SynaxPluginAdminService({ registry });
    const operator = context('operator', ['plugins.inspect', 'plugins.observe', 'plugins.manage']);

    const enabled = await service.execute({ type: 'plugin.enable', pluginId: 'test.admin', expectedRevision: 1 }, operator);
    assertSerializable(enabled);
    expect(enabled).toMatchObject({
      ok: true,
      data: { accepted: true, desiredRevision: 2 },
    });
    const operationId = (enabled as any).data.operationId as string;
    expect(typeof operationId).toBe('string');
    expect(typeof (enabled as any).data.managerEpoch).toBe('string');
    const waited = await service.execute({ type: 'operation.wait', operationId, timeoutMs: 5_000 }, operator);
    expect(waited).toMatchObject({ ok: true, data: { status: 'succeeded', id: operationId } });

    const conflict = await service.execute(
      { type: 'plugin.disable', pluginId: 'test.admin', expectedRevision: 0 },
      operator,
    );
    expect(conflict).toMatchObject({
      ok: true,
      data: { accepted: false, currentRevision: 2 },
    });
    expect(typeof (conflict as any).data.conflict.managerEpoch).toBe('string');
    assertSerializable(conflict);
  });

  test('joins descriptors with current resolvability without a second cache', async () => {
    const registry = await createRegistry(true);
    const service = new SynaxPluginAdminService({ registry });
    const inspector = context('inspector', ['plugins.inspect']);

    const result = await service.execute({ type: 'descriptor.list', contributionType: 'provider' }, inspector);

    expect(result).toMatchObject({
      ok: true,
      data: [
        {
          pluginId: 'test.admin',
          canonicalId: 'test.admin/main',
          executable: true,
          metadata: { category: 'test' },
          pluginState: 'active',
          resolvable: true,
        },
      ],
    });
    assertSerializable(result);
  });

  test('bounds global and per-principal subscriptions and releases capacity on disconnect', async () => {
    const registry = await createRegistry(true);
    const service = new SynaxPluginAdminService({
      registry,
      limits: { global: 1, perPrincipal: 1, creationsPerMinute: 2, idleTimeoutMs: 5_000, maximumLifetimeMs: 5_000 },
    });
    const observer = context('observer', ['plugins.observe']);
    const first = await service.subscribe({}, observer);

    await expect(service.subscribe({}, observer)).rejects.toThrow('capacity');
    await first.return();
    const second = await service.subscribe({}, observer);
    await second.return();
  });

  test('closes subscriptions on authorization loss and enforces idle and maximum lifetime bounds', async () => {
    const registry = await createRegistry(true);
    let allowed = true;
    const observer = context('bounded-observer', ['plugins.observe']);
    const service = new SynaxPluginAdminService({
      registry,
      authorize: () => allowed,
      limits: { global: 1, perPrincipal: 1, creationsPerMinute: 10, idleTimeoutMs: 20, maximumLifetimeMs: 100 },
    });
    const denied = await service.subscribe({}, observer);
    allowed = false;
    await expect(denied.next()).rejects.toThrow();

    allowed = true;
    const idle = await service.subscribe({}, observer);
    expect((await idle.next()).done).toBe(true);

    const lifetimeService = new SynaxPluginAdminService({
      registry,
      limits: { global: 1, perPrincipal: 1, creationsPerMinute: 10, idleTimeoutMs: 1_000, maximumLifetimeMs: 20 },
    });
    const lifetime = await lifetimeService.subscribe({}, observer);
    expect((await lifetime.next()).done).toBe(true);
  });

  test('rejects malformed plugin ids before Registry mutation', async () => {
    const registry = await createRegistry(true);
    const service = new SynaxPluginAdminService({ registry });
    const operator = context('operator', ['plugins.manage']);
    const before = await registry.snapshot();

    expect(await service.execute({ type: 'plugin.disable', pluginId: '../test.admin' }, operator)).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect((await registry.snapshot()).desiredRevision).toBe(before.desiredRevision);
  });

  test('distinguishes observation timeout from an operation terminal state', async () => {
    const terminal = {
      id: 'epoch:1',
      managerEpoch: 'epoch',
      affectedPluginIds: ['test.admin'],
      status: 'succeeded' as const,
      desiredRevision: 1,
      targetGenerations: { 'test.admin': 1 },
    };
    const registry = {
      waitOperation: async () => new Promise<never>(() => undefined),
      queryOperation: async () => terminal,
    } as unknown as PluginRegistry;
    const service = new SynaxPluginAdminService({ registry });
    const observer = context('observer', ['plugins.observe']);

    expect(await service.execute({ type: 'operation.wait', operationId: terminal.id, timeoutMs: 10 }, observer)).toMatchObject({
      ok: false,
      error: { code: 'observation_timeout', retryable: true },
    });
    expect(await service.execute({ type: 'operation.query', operationId: terminal.id }, observer)).toMatchObject({
      ok: true,
      data: { id: terminal.id, status: 'succeeded' },
    });
  });
});

async function createRegistry(enabled: boolean): Promise<PluginRegistry> {
  const root = mkdtempSync(join(tmpdir(), 'synax-admin-'));
  roots.push(root);
  const registry = new PluginRegistry({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId: `synax-admin:${crypto.randomUUID()}`,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('test'),
    }),
  });
  registries.push(registry);
  await registry.start();
  const result = await registry.register(adminPlugin(), { enabled });
  if (!result.accepted) throw new Error('registration rejected');
  await result.operation.wait();
  return registry;
}

function adminPlugin(): DeclarativePlugin {
  return {
    manifest: {
      manifestVersion: 1,
      id: 'test.admin',
      name: 'Admin Test',
      version: '1.0.0',
      runtime: { main: 'inline' },
      contributes: {
        provider: {
          id: 'main',
          executable: true,
          displayName: 'Admin Provider',
          metadata: { category: 'test' },
        },
      },
    },
    setup(ctx) {
      ctx.bind({ type: 'provider', id: 'main', factory: () => ({ id: 'value' }) });
    },
  };
}

function context(principalId: string, grants: PluginAdminContext['grants']): PluginAdminContext {
  return { principalId, grants, transport: 'direct' };
}

function assertSerializable(value: PluginAdminResult): void {
  expect(structuredClone(value)).toEqual(value);
  expect(JSON.parse(JSON.stringify(value))).toEqual(value);
}
