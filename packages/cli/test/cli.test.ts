import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Command } from 'commander';
import {
  createLoggerRuntime,
  createMemorySink,
  getGlobalLoggerRuntime,
  resetGlobalLoggerRuntime,
  setGlobalLoggerRuntime,
  type LogSink,
  type LoggerRuntime,
  type MemoryLogSink,
} from '@nerax-ai/logger';
import { createCliProgram, runCli } from '../src/cli';
import { fetchServerApi } from '../src/server-api';
import { CLI_VERSION } from '../src/version';
import packageJson from '../package.json';

afterEach(async () => {
  await resetGlobalLoggerRuntime({ closePrevious: true });
});

function memoryRuntime(): { runtime: LoggerRuntime; sink: MemoryLogSink } {
  const sink = createMemorySink();
  return { runtime: createLoggerRuntime({ appName: 'synax-test', console: false, sinks: [sink] }), sink };
}

function captureConsole() {
  const original = console.log;
  const calls: string[] = [];
  console.log = (...args: unknown[]) => calls.push(String(args[0] ?? ''));
  return {
    calls,
    restore() {
      console.log = original;
    },
  };
}

function mockFetch(data: unknown) {
  const original = globalThis.fetch;
  const fetchMock = mock(async () => new Response(JSON.stringify({ success: true, data })));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return {
    fetchMock,
    restore() {
      globalThis.fetch = original;
    },
  };
}

function withEnv(name: string, value: string | undefined) {
  const previous = process.env[name];
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
  return () => {
    if (previous === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = previous;
    }
  };
}

describe('runCli', () => {
  test('program version matches package version', () => {
    expect(createCliProgram().version()).toBe(packageJson.version);
    expect(createCliProgram().version()).toBe(CLI_VERSION);
  });

  test('closes the logger runtime after one-shot commands', async () => {
    const { runtime } = memoryRuntime();
    const program = new Command();
    program
      .name('synax')
      .command('noop')
      .action(() => {});

    const result = await runCli(['node', 'synax', 'noop'], runtime, () => program);

    expect(result.longRunning).toBe(false);
    expect(runtime.isClosed()).toBe(true);
    expect(getGlobalLoggerRuntime()).toBeUndefined();
  });

  test('keeps the logger runtime open after the real start command marks long-running', async () => {
    const { runtime } = memoryRuntime();

    const result = await runCli(['node', 'synax', 'start'], runtime, (context) =>
      createCliProgram({
        ...context,
        startServer: async () => {},
      }),
    );

    expect(result.longRunning).toBe(true);
    expect(runtime.isClosed()).toBe(false);
    expect(getGlobalLoggerRuntime()).toBe(runtime);
    await runtime.close();
  });

  test('returns and awaits the async Server close handle for long-running ownership', async () => {
    const { runtime } = memoryRuntime();
    let closes = 0;
    const result = await runCli(['node', 'synax', 'start'], runtime, (context) =>
      createCliProgram({
        ...context,
        startServer: async () => ({ close: async () => void closes++ }),
      }),
    );

    expect(result.longRunning).toBe(true);
    expect(result.close).toBeDefined();
    await Promise.all([result.close?.(), result.close?.()]);
    expect(closes).toBe(1);
    expect(runtime.isClosed()).toBe(true);
    expect(getGlobalLoggerRuntime()).toBeUndefined();
  });

  test('rejects a malformed port before taking the registry lease', async () => {
    const { runtime } = memoryRuntime();
    const restore = withEnv('PORT', undefined);
    try {
      await expect(runCli(['bun', 'synax', 'start', '--port', '3000oops'], runtime)).rejects.toThrow('Invalid Synax port');
      expect(runtime.isClosed()).toBe(true);
    } finally {
      restore();
    }
  });

  test('closes the owned logger even when server shutdown fails', async () => {
    const { runtime } = memoryRuntime();
    const result = await runCli(['bun', 'synax', 'start'], runtime, (context) =>
      createCliProgram({
        ...context,
        startServer: async () => ({ close: async () => { throw new Error('shutdown failed'); } }),
      }),
    );
    await expect(result.close!()).rejects.toThrow('shutdown failed');
    expect(runtime.isClosed()).toBe(true);
    expect(getGlobalLoggerRuntime()).toBeUndefined();
  });

  test('logs failures, closes the logger runtime, and clears the global runtime', async () => {
    const { runtime, sink } = memoryRuntime();
    const program = new Command();
    program
      .name('synax')
      .command('fail')
      .action(() => {
        throw new Error('boom');
      });

    await expect(runCli(['node', 'synax', 'fail'], runtime, () => program)).rejects.toThrow('boom');

    expect(runtime.isClosed()).toBe(true);
    expect(getGlobalLoggerRuntime()).toBeUndefined();
    expect(sink.records.some((record) => record.message === 'Synax CLI failed:')).toBe(true);
    expect(sink.records.some((record) => record.error?.message === 'boom')).toBe(true);
  });

  test('does not close an existing compatible global logger runtime', async () => {
    const existing = createLoggerRuntime({ appName: 'synax-test', console: false });
    const runtime = createLoggerRuntime({ appName: 'synax-test', console: false });
    setGlobalLoggerRuntime(existing);
    const program = new Command();
    program
      .name('synax')
      .command('noop')
      .action(() => {});

    const result = await runCli(['node', 'synax', 'noop'], runtime, () => program);

    expect(result.longRunning).toBe(false);
    expect(runtime.isClosed()).toBe(true);
    expect(existing.isClosed()).toBe(false);
    expect(getGlobalLoggerRuntime()).toBe(existing);
  });

  test('does not close the runtime when it was already installed globally by the caller', async () => {
    const runtime = createLoggerRuntime({ appName: 'synax-test', console: false });
    setGlobalLoggerRuntime(runtime);
    const program = new Command();
    program
      .name('synax')
      .command('noop')
      .action(() => {});

    const result = await runCli(['node', 'synax', 'noop'], runtime, () => program);

    expect(result.longRunning).toBe(false);
    expect(runtime.isClosed()).toBe(false);
    expect(getGlobalLoggerRuntime()).toBe(runtime);
  });

  test('keeps the original error and clears owned runtime when failure logging throws', async () => {
    const throwingSink: LogSink = {
      name: 'throwing',
      write() {
        throw new Error('sink boom');
      },
    };
    const runtime = createLoggerRuntime({
      appName: 'synax-test',
      console: false,
      failurePolicy: 'throw-immediately',
      sinks: [throwingSink],
    });
    const program = new Command();
    program
      .name('synax')
      .command('fail')
      .action(() => {
        throw new Error('command boom');
      });

    await expect(runCli(['node', 'synax', 'fail'], runtime, () => program)).rejects.toThrow('command boom');

    expect(runtime.isClosed()).toBe(true);
    expect(getGlobalLoggerRuntime()).toBeUndefined();
  });

  test('keeps the original error and clears owned runtime when runtime close fails', async () => {
    const closingSink: LogSink = {
      name: 'closing',
      write() {},
      close() {
        throw new Error('close boom');
      },
    };
    const runtime = createLoggerRuntime({
      appName: 'synax-test',
      console: false,
      failurePolicy: 'throw-on-flush',
      sinks: [closingSink],
    });
    const program = new Command();
    program
      .name('synax')
      .command('fail')
      .action(() => {
        throw new Error('command boom');
      });

    await expect(runCli(['node', 'synax', 'fail'], runtime, () => program)).rejects.toThrow('command boom');

    expect(runtime.isClosed()).toBe(true);
    expect(getGlobalLoggerRuntime()).toBeUndefined();
  });

  test('status command prints server status as json', async () => {
    const { runtime } = memoryRuntime();
    const fetchMock = mockFetch({
      runtime: { id: 'runtime', display: 'running' },
      providers: [],
      groups: [],
      dispatchers: [],
    });
    const consoleCapture = captureConsole();
    try {
      await runCli(['node', 'synax', 'status', '--json'], runtime);
    } finally {
      fetchMock.restore();
      consoleCapture.restore();
    }

    expect(consoleCapture.calls.join('\n')).toContain('"display": "running"');
  });

  test('stats command prints request and token totals', async () => {
    const { runtime } = memoryRuntime();
    const fetchMock = mockFetch({
      requestCount: 2,
      rpm: 2,
      currentConcurrency: 1,
      tokenTotal: 42,
      tpm: 42,
      successRate: 0.5,
      failureRate: 0.5,
      coverage: { isPartial: false },
    });
    const consoleCapture = captureConsole();
    try {
      await runCli(['node', 'synax', 'stats'], runtime);
    } finally {
      fetchMock.restore();
      consoleCapture.restore();
    }

    expect(consoleCapture.calls).toContain('Requests: 2');
    expect(consoleCapture.calls).toContain('Current concurrency: 1');
    expect(consoleCapture.calls).toContain('Tokens: 42');
  });

  test('runtime commands send bearer token when configured', async () => {
    const { runtime } = memoryRuntime();
    const fetchMock = mockFetch({
      runtime: { id: 'runtime', display: 'running' },
      providers: [],
      groups: [],
      dispatchers: [],
    });
    const consoleCapture = captureConsole();
    try {
      await runCli(['node', 'synax', 'status', '--auth-token', 'test-token'], runtime);
    } finally {
      consoleCapture.restore();
      fetchMock.restore();
    }

    const [url, init] = fetchMock.fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:3000/api/runtime/status');
    expect((init?.headers as Headers).get('authorization')).toBe('Bearer test-token');
  });

  test('cancel command posts operation cancellation', async () => {
    const { runtime } = memoryRuntime();
    const fetchMock = mockFetch({ operationId: 'op-1', result: 'accepted' });
    const consoleCapture = captureConsole();
    try {
      await runCli(['node', 'synax', 'cancel', 'op-1'], runtime);
    } finally {
      consoleCapture.restore();
      fetchMock.restore();
    }

    const [url, init] = fetchMock.fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:3000/api/operations/op-1/cancel');
    expect(init?.method).toBe('POST');
    expect(consoleCapture.calls).toContain('Operation op-1: accepted');
  });

  test('runtime commands do not leak env auth token to implicit localhost', async () => {
    const { runtime } = memoryRuntime();
    const restoreToken = withEnv('SYNAX_AUTH_TOKEN', 'prod-token');
    const restoreServer = withEnv('SYNAX_SERVER_URL', undefined);
    const fetchMock = mockFetch({
      runtime: { id: 'runtime', display: 'running' },
      providers: [],
      groups: [],
      dispatchers: [],
    });
    const consoleCapture = captureConsole();
    try {
      await runCli(['node', 'synax', 'status'], runtime);
    } finally {
      consoleCapture.restore();
      fetchMock.restore();
      restoreToken();
      restoreServer();
    }

    const [_url, init] = fetchMock.fetchMock.mock.calls[0];
    expect((init?.headers as Headers).get('authorization')).toBeNull();
  });

  test('server api preserves json error bodies for non-2xx responses', async () => {
    const original = globalThis.fetch;
    const fetchMock = mock(
      async () => new Response(JSON.stringify({ success: false, error: 'still referenced' }), { status: 409 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      await expect(fetchServerApi({ server: 'http://localhost:3000' }, '/api/providers/openai')).rejects.toThrow(
        'still referenced',
      );
    } finally {
      globalThis.fetch = original;
    }
  });

  test('provider list reads from server when server URL is configured', async () => {
    const { runtime } = memoryRuntime();
    const fetchMock = mockFetch([{ id: 'openai', use: 'provider-openai' }]);
    const consoleCapture = captureConsole();
    try {
      await runCli(['node', 'synax', 'provider', 'list', '--server', 'http://127.0.0.1:3001'], runtime);
    } finally {
      consoleCapture.restore();
      fetchMock.restore();
    }

    const [url, init] = fetchMock.fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:3001/api/providers');
    expect((init?.headers as Headers).get('authorization')).toBeNull();
    expect(consoleCapture.calls).toContain('  - openai: provider-openai');
  });

  test('group remove writes through server when server URL is configured', async () => {
    const { runtime } = memoryRuntime();
    const fetchMock = mockFetch({ message: 'Group removed' });
    const consoleCapture = captureConsole();
    try {
      await runCli(['node', 'synax', 'group', 'remove', 'coding', '--server', 'http://127.0.0.1:3001'], runtime);
    } finally {
      consoleCapture.restore();
      fetchMock.restore();
    }

    const [url, init] = fetchMock.fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:3001/api/groups/coding');
    expect(init?.method).toBe('DELETE');
    expect((init?.headers as Headers).get('authorization')).toBeNull();
    expect(consoleCapture.calls).toContain('Group removed');
  });

  test('plugin commands use the shared Host administration adapter without a local Registry', async () => {
    const { runtime } = memoryRuntime();
    const original = globalThis.fetch;
    const calls: Array<{ url: string; authorization: string | null; client: string | null; body: string }> = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        authorization: headers.get('authorization'),
        client: headers.get('x-synax-plugin-client'),
        body: String(init?.body ?? ''),
      });
      return Response.json({
        ok: true,
        action: 'snapshot.get',
        data: { managerEpoch: 'epoch', desiredRevision: 1, watermark: 0, plugins: {} },
      });
    }) as typeof fetch;
    const capture = captureConsole();
    try {
      await runCli(
        ['node', 'synax', 'plugin', 'snapshot', '--server', 'https://synax.example', '--auth-token', 'token'],
        runtime,
      );
    } finally {
      capture.restore();
      globalThis.fetch = original;
    }

    expect(calls).toEqual([
      {
        url: 'https://synax.example/api/plugins/actions',
        authorization: 'Bearer token',
        client: 'cli',
        body: JSON.stringify({ type: 'snapshot.get' }),
      },
    ]);
  });
});
