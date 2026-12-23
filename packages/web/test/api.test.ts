import { describe, expect, mock, test } from 'bun:test';
import { SynaxWebClient } from '../src/api';

describe('SynaxWebClient', () => {
  test('fetches runtime status with bearer authorization', async () => {
    const fetchImpl = mock(
      async () => new Response(JSON.stringify({ success: true, data: { runtime: { display: 'running' } } })),
    );
    const client = new SynaxWebClient({
      baseUrl: 'http://localhost:3000/',
      authToken: 'test-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const status = await client.getRuntimeStatus();
    const [url, init] = fetchImpl.mock.calls[0];

    expect(status.runtime.display).toBe('running');
    expect(url).toBe('http://localhost:3000/api/runtime/status');
    expect((init?.headers as Headers).get('authorization')).toBe('Bearer test-token');
  });

  test('throws diagnostics for server errors', async () => {
    const fetchImpl = mock(
      async () => new Response(JSON.stringify({ success: false, error: 'denied' }), { status: 200 }),
    );
    const client = new SynaxWebClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(client.getAnalyticsSummary()).rejects.toThrow('denied');
  });

  test('preserves json error bodies for non-2xx responses', async () => {
    const fetchImpl = mock(
      async () => new Response(JSON.stringify({ success: false, error: 'still referenced' }), { status: 409 }),
    );
    const client = new SynaxWebClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(client.deleteProvider('openai')).rejects.toThrow('still referenced');
  });

  test('fetches analytics summary including current concurrency', async () => {
    const fetchImpl = mock(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              requestCount: 2,
              rpm: 2,
              currentConcurrency: 1,
              tokenTotal: 42,
              tpm: 42,
              successRate: 1,
              failureRate: 0,
            },
          }),
        ),
    );
    const client = new SynaxWebClient({
      baseUrl: 'http://localhost:3000',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const summary = await client.getAnalyticsSummary();

    expect(summary.currentConcurrency).toBe(1);
  });

  test('defaults missing current concurrency from older analytics responses', async () => {
    const fetchImpl = mock(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              requestCount: 2,
              rpm: 2,
              tokenTotal: 42,
              tpm: 42,
              successRate: 1,
              failureRate: 0,
            },
          }),
        ),
    );
    const client = new SynaxWebClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const summary = await client.getAnalyticsSummary();

    expect(summary.currentConcurrency).toBe(0);
  });

  test('binds the default fetch implementation for browser runtimes', async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<[RequestInfo | URL, RequestInit | undefined]> = [];
    const fetchImpl = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      if (this !== globalThis) throw new TypeError('Illegal invocation');
      calls.push([input, init]);
      return new Response(JSON.stringify({ success: true, data: { runtime: { display: 'running' } } }));
    } as typeof fetch;
    Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetchImpl });
    try {
      const client = new SynaxWebClient();

      const status = await client.getRuntimeStatus();

      expect(status.runtime?.display).toBe('running');
      expect(calls[0]?.[0]).toBe('/api/runtime/status');
    } finally {
      Object.defineProperty(globalThis, 'fetch', { configurable: true, value: originalFetch });
    }
  });

  test('creates and deletes resources through server APIs', async () => {
    const fetchImpl = mock(async () => new Response(JSON.stringify({ success: true, data: { ok: true } })));
    const client = new SynaxWebClient({
      baseUrl: 'http://localhost:3000',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await client.createProvider({ id: 'openai', use: '@synax-ai/provider-openai/main' });
    await client.deleteProvider('openai');

    const [createUrl, createInit] = fetchImpl.mock.calls[0];
    const [deleteUrl, deleteInit] = fetchImpl.mock.calls[1];
    expect(createUrl).toBe('http://localhost:3000/api/providers');
    expect(createInit?.method).toBe('POST');
    expect((createInit?.headers as Headers).get('content-type')).toBe('application/json');
    expect(createInit?.body).toBe(JSON.stringify({ id: 'openai', use: '@synax-ai/provider-openai/main' }));
    expect(deleteUrl).toBe('http://localhost:3000/api/providers/openai');
    expect(deleteInit?.method).toBe('DELETE');
  });

  test('cancels operations through server API', async () => {
    const fetchImpl = mock(
      async () => new Response(JSON.stringify({ success: true, data: { operationId: 'op-1', result: 'accepted' } })),
    );
    const client = new SynaxWebClient({
      baseUrl: 'http://localhost:3000',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await client.cancelOperation('op-1');
    const [url, init] = fetchImpl.mock.calls[0];

    expect(result.result).toBe('accepted');
    expect(url).toBe('http://localhost:3000/api/operations/op-1/cancel');
    expect(init?.method).toBe('POST');
  });

  test('passes an abort signal to server requests', async () => {
    const fetchImpl = mock(async () => new Response(JSON.stringify({ success: true, data: {} })));
    const client = new SynaxWebClient({ fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 10 });

    await client.getRuntimeStatus();

    const [_url, init] = fetchImpl.mock.calls[0];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  test('uses the shared plugin DTO adapter with Web transport identity', async () => {
    const fetchImpl = mock(async () =>
      Response.json({
        ok: true,
        action: 'snapshot.get',
        data: { managerEpoch: 'epoch', desiredRevision: 2, watermark: 1, plugins: {} },
      }),
    );
    const client = new SynaxWebClient({
      baseUrl: 'https://synax.example',
      authToken: 'token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const snapshot = await client.getPluginSnapshot();
    const [url, init] = fetchImpl.mock.calls[0];

    expect(snapshot).toMatchObject({ managerEpoch: 'epoch', desiredRevision: 2 });
    expect(url).toBe('https://synax.example/api/plugins/actions');
    expect((init?.headers as Headers).get('authorization')).toBe('Bearer token');
    expect((init?.headers as Headers).get('x-synax-plugin-client')).toBe('web');
    expect(init?.body).toBe(JSON.stringify({ type: 'snapshot.get' }));
  });
});

test('diagnostic client encodes opaque request ids, rejects unauthorized and legacy responses', async () => {
  const urls: string[] = [];
  const client = new SynaxWebClient({
    baseUrl: 'http://localhost',
    fetchImpl: (async (url: string) => {
      urls.push(url);
      return new Response('Unavailable', { status: urls.length === 1 ? 403 : 404 });
    }) as typeof fetch,
  });
  await expect(
    client.getDiagnostics({ requestId: 'r &?/', group: 'a', before: 90, output: 'tools' }),
  ).rejects.toMatchObject({
    status: 403,
  });
  expect(urls[0]).toBe('http://localhost/api/diagnostics?requestId=r+%26%3F%2F&group=a&before=90&output=tools');
  await expect(client.getDiagnostics()).rejects.toMatchObject({ status: 404 });
});

test('retained cost queries keep the half-open time range and group', async () => {
  let url = '';
  const client = new SynaxWebClient({
    baseUrl: 'http://localhost',
    fetchImpl: (async (u: string) => {
      url = u;
      return Response.json({ success: true, data: { rows: [] } });
    }) as typeof fetch,
  });
  expect((await client.getCosts({ by: 'provider', from: 0, to: 10, group: 'test/a' })).rows).toEqual([]);
  expect(url).toBe('http://localhost/api/costs?by=provider&from=0&to=10&group=test%2Fa');
});

test('manual check posts only an existing target and explicit choice, and supports cancellation', async () => {
  const controller = new AbortController();
  const input = { group: 'dev', provider: 'p', model: 'm', kind: 'tools' as const, revision: 'rev', confirmed: true };
  const client = new SynaxWebClient({
    baseUrl: 'http://localhost',
    fetchImpl: (async (url: string, init: RequestInit) => {
      expect(url).toBe('http://localhost/api/checks');
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body))).toEqual(input);
      expect(init.signal?.aborted).toBe(true);
      return Response.json({ success: true, data: { status: 'cancelled' } });
    }) as typeof fetch,
  });
  controller.abort();
  expect((await client.checkMember(input, controller.signal)).status).toBe('cancelled');
});
