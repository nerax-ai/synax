import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { ManagedGateway } from '../src/managed';
import { gatewayHandler, remoteGateway } from '../src/managed-http';
import type { Provider } from '@synax-ai/sdk';

test('embedded and remote share revisions; key rotation, revocation and restart are fail closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'managed-')),
    file = join(dir, 'models.bin'),
    key = randomBytes(32);
  const calls: string[] = [];
  const provider = (p: { id: string }, secret: string) =>
    ({
      id: p.id,
      name: p.id,
      language: {
        async *stream(req: { model: string }) {
          calls.push(secret + req.model);
          yield { type: 'finish', finishReason: 'stop' };
        },
      },
    }) as unknown as Provider;
  const tokens = { admin: 'a'.repeat(40), inference: 'i'.repeat(40) };
  let host = new ManagedGateway({ file, key, provider });
  const remote = remoteGateway(tokens, (path, init) =>
    gatewayHandler(host, tokens)(new Request('https://local' + path, init)),
  );
  const item = { id: 'p', protocol: 'openai-chat' as const, baseURL: 'https://test.invalid/v1' };
  const request = {
    model: 'team',
    messages: [
      { role: 'system' as const, content: [{ type: 'text' as const, text: 'help' }] },
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] },
    ],
  };
  try {
    expect((await remote.snapshot()).revision).toBe(0);
    await host.change({ action: 'provider', revision: 0, ...item, apiKey: 'upstream-private' });
    await expect(
      remote.change({ action: 'provider', revision: 1, ...item, baseURL: 'https://elsewhere.test' }),
    ).rejects.toThrow();
    await expect(remote.change({ action: 'deleteProvider', revision: 0, id: 'p' })).rejects.toThrow();
    const view = await remote.change({
      action: 'group',
      revision: 1,
      id: 'team',
      members: [{ provider: 'p', model: 'lite', capabilities: [] }],
    });
    expect(JSON.stringify(view)).not.toContain('upstream-private');
    expect(readFileSync(file).includes('upstream-private')).toBe(false);
    const ref = view.groups[0].ref;
    await expect(Array.fromAsync(remote.stream(request, ref, ['tools']))).rejects.toThrow();
    await Array.fromAsync(remote.stream(request, ref));
    await expect(Array.fromAsync(host.stream(request, 'wrong'))).rejects.toThrow();
    await expect(host.change({ action: 'deleteProvider', revision: 2, id: 'p' })).rejects.toThrow();
    await remote.change({ action: 'provider', revision: 2, ...item, apiKey: 'new-secret' });
    await host.close();
    expect(() => new ManagedGateway({ file, key: randomBytes(32), provider })).toThrow();
    host = new ManagedGateway({ file, key, provider });
    await Array.fromAsync(host.stream(request, ref));
    expect(calls).toEqual(['upstream-privatelite', 'new-secretlite']);
    expect((await remote.snapshot()).groups[0].calls).toBe(1);
    const swapped = remoteGateway({ admin: tokens.inference, inference: tokens.admin }, (path, init) =>
      gatewayHandler(host, tokens)(new Request('https://local' + path, init)),
    );
    await expect(swapped.snapshot()).rejects.toThrow();
    await expect(Array.fromAsync(swapped.stream(request, ref))).rejects.toThrow();
    renameSync(dir, dir + '.offline');
    try {
      await expect(host.change({ action: 'revoke', revision: 3, id: 'p' })).rejects.toThrow();
    } finally {
      renameSync(dir + '.offline', dir);
    }
    expect((await remote.snapshot()).revision).toBe(3);
    await remote.change({ action: 'revoke', revision: 3, id: 'p' });
    await expect(Array.fromAsync(remote.stream(request, ref))).rejects.toThrow();
    expect(calls.length).toBe(2);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('eligibility, ordered failover, cooldown and scoped cancellation survive unrelated edits', async () => {
  const calls: string[] = [];
  const host = new ManagedGateway({
    key: randomBytes(32),
    provider: ({ id }) =>
      ({
        id,
        name: id,
        language: {
          async *stream({ model }: { model: string }) {
            calls.push(model);
            if (model === 'busy') throw Object.assign(Error('upstream-private'), { status: 429 });
            yield { type: 'text-delta', id: 't', delta: 'reply' };
            yield { type: 'finish', finishReason: 'stop' };
          },
        },
      }) as unknown as Provider,
  });
  const req = {
    model: 'chat',
    messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] }],
  };
  try {
    await host.change({
      action: 'provider',
      revision: 0,
      id: 'p',
      apiKey: 'synthetic',
      baseURL: 'https://example.org',
      protocol: 'openai-chat',
    });
    const group = {
      action: 'group' as const,
      id: 'chat',
      members: ['busy', 'fast'].map((model) => ({ model, provider: 'p', capabilities: ['tools' as const] })),
    };
    const ref = (await host.change({ ...group, revision: 1 })).groups[0].ref;
    await Array.fromAsync(host.stream(req, ref, ['tools']));
    await host.change({ ...group, id: 'another', revision: 2 });
    await Array.fromAsync(host.stream(req, ref));
    expect(calls).toEqual(['busy', 'fast', 'fast']);
    const stream = host.stream(req, ref);
    await stream.next();
    await host.change({ action: 'revoke', revision: 3, id: 'p' });
    await expect(stream.next()).rejects.toThrow('gateway_inference_failed');
    await host.change({ action: 'deleteGroup', revision: 4, id: 'chat' });
    const recreated = await host.change({ ...group, revision: 5 });
    expect(recreated.groups.find((g) => g.id === 'chat')?.ref).not.toBe(ref);
    await expect(Array.fromAsync(host.stream(req, ref))).rejects.toThrow();
  } finally {
    await host.close();
  }
});

test('managed diagnostics share bounded trace and health across transports, never disclose secrets to inference', async () => {
  const tokens = { admin: 'a'.repeat(40), inference: 'i'.repeat(40) };
  let invoked = 0;
  const gateway = new ManagedGateway({
    prices: { p: { large: { input: 2, output: 8 } } },
    key: randomBytes(32),
    provider: (p) => ({
      id: p.id,
      name: p.id,
      language: {
        async generate() {
          throw Error();
        },
        async models() {
          return [];
        },
        async *stream() {
          invoked++;
          yield { type: 'text-delta', id: '1', delta: 'private output' };
          yield {
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: { total: 5, noCache: 5 }, outputTokens: { total: 2 } },
          } as any;
        },
      },
    }),
  });
  const handle = gatewayHandler(gateway, tokens);
  const client = remoteGateway(tokens, (path, init) => handle(new Request('https://example.test' + path, init)));
  try {
    await gateway.change({
      action: 'provider',
      id: 'p',
      baseURL: 'https://provider.test',
      protocol: 'openai-chat',
      apiKey: 'private-key',
      revision: 0,
    });
    const view = await gateway.change({
      action: 'group',
      id: 'dev',
      revision: 1,
      members: [
        { provider: 'p', model: 'tiny', capabilities: [] },
        { provider: 'p', model: 'large', capabilities: ['tools'] },
      ],
    });
    const req = {
      model: 'dev',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'private input' }] }],
    };
    await Array.fromAsync(client.stream(req, view.groups[0].ref, ['tools']));
    const report = await client.diagnostics!({});
    expect(report.requests[0]).toMatchObject({ attempts: 1, model: 'large', fallbacks: 0 });
    expect((await client.diagnostics!({ output: 'tools' })).requests).toEqual([]);
    expect(report.requests[0]).toMatchObject({ stream: true, finishReason: 'stop', usage: { total: 7 } });
    const id = report.requests[0].id;
    const charges = await client.costs!({ requestId: id });
    expect(charges.rows[0]).toMatchObject({ calls: 1, estimatedUsd: 0.000026 });
    expect(charges).toEqual(await gateway.costs({ requestId: id }));
    const info = await gateway.diagnostics({ requestId: id });
    expect(info.requests[0].steps?.map((s) => s.reason)).toEqual(['tools', 'success']);
    expect(info.members.map((m) => m.state)).toEqual(['unobserved', 'healthy']);
    expect(JSON.stringify(info)).not.toMatch(/private|provider.test/);
    expect((await client.diagnostics!({ requestId: id })).requests).toEqual(info.requests);
    expect(invoked).toBe(1);
    const denied = await handle(
      new Request('https://example.test/v1/managed/diagnostics', {
        headers: { authorization: 'Bearer ' + tokens.inference },
      }),
    );
    expect(denied.status).toBe(403);
    expect(await gateway.snapshot()).not.toHaveProperty('requests');
  } finally {
    await gateway.close();
  }
});

test('managed checks require both roles for active calls and abort on credential revocation', async () => {
  const tokens = { admin: 'a'.repeat(40), inference: 'i'.repeat(40) };
  let started!: () => void;
  const ready = new Promise<void>((resolve) => (started = resolve));
  let calls = 0;
  const host = new ManagedGateway({
    key: randomBytes(32),
    provider: (p) => ({
      id: p.id,
      name: p.id,
      language: {
        async models() {
          throw Error();
        },
        async generate() {
          throw Error();
        },
        async *stream(r) {
          calls++;
          started();
          await new Promise((_, reject) =>
            r.abortSignal!.addEventListener('abort', () => reject(Error('secret')), { once: true }),
          );
        },
      },
    }),
  });
  try {
    const handle = gatewayHandler(host, tokens);
    const client = remoteGateway(tokens, (path, init) => handle(new Request('https://test.invalid' + path, init)));
    await host.change({
      action: 'provider',
      id: 'p',
      baseURL: 'https://provider.test',
      protocol: 'openai-chat',
      apiKey: 'private',
      revision: 0,
    });
    await host.change({
      action: 'group',
      id: 'dev',
      revision: 1,
      members: [{ provider: 'p', model: 'large', capabilities: [] }],
    });
    const { revision } = (await client.diagnostics!()).members[0];
    const input = { group: 'dev', provider: 'p', model: 'large', revision, kind: 'stream' as const, confirmed: true };
    for (const token of Object.values(tokens)) {
      const res = await handle(
        new Request('https://test.invalid/v1/managed/checks', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token },
          body: JSON.stringify(input),
        }),
      );
      expect(res.status).toBe(403);
    }
    expect((await client.check!({ ...input, kind: 'connection' })).status).toBe('unverified');
    expect(calls).toBe(0);
    const task = client.check!(input);
    await ready;
    await host.change({ action: 'revoke', revision: 2, id: 'p' });
    expect((await task).status).toBe('cancelled');
    expect((await client.check!(input)).status).toBe('unavailable');
    expect(calls).toBe(1);
  } finally {
    await host.close();
  }
});

test('managed provider keeps local catalog on rotation and applies it before inference', async () => {
  let requests = 0;
  const host = new ManagedGateway({
    key: randomBytes(32),
    provider: ({ id }) => ({
      id,
      name: id,
      language: {
        async models() {
          throw Error('never discover');
        },
        async generate() {
          throw Error('not used');
        },
        async *stream() {
          requests++;
          yield { type: 'finish', finishReason: 'stop' } as const;
        },
      },
    }),
  });
  try {
    const p = {
      action: 'provider' as const,
      id: 'p',
      protocol: 'openai-chat' as const,
      baseURL: 'https://test.invalid/v1',
      apiKey: 'one',
    };
    const models = [{ id: 'm', name: 'M', limits: { output: 12 }, capabilities: { tools: false } }];
    await host.change({ ...p, revision: 0, models });
    const group = await host.change({
      action: 'group',
      id: 'work',
      revision: 1,
      members: [{ provider: 'p', model: 'm', capabilities: ['tools'] }],
    });
    const rotated = await host.change({ ...p, apiKey: 'two', revision: 2 });
    expect(rotated.providers[0].models).toEqual(models);
    await expect(host.change({ ...p, revision: 3, models: [] })).rejects.toThrow();
    const input = {
      model: 'work',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'ok' }] }],
    };
    await expect(
      Array.fromAsync(host.stream({ ...input, maxOutputTokens: 13 }, group.groups[0].ref)),
    ).rejects.toThrow();
    await expect(Array.fromAsync(host.stream(input, group.groups[0].ref, ['tools']))).rejects.toThrow();
    expect(requests).toBe(0);
  } finally {
    await host.close();
  }
});
