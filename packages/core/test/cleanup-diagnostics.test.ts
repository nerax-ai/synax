import { expect, test } from 'bun:test';
import { createLogger } from '@nerax-ai/logger';
import type { GatewayEvent, ResourceLeaseScope } from '@synax-ai/sdk';
import { acquireResourceLeases } from '../src/resource-leases';
import { DefaultDispatcher } from '../src/default-dispatcher';
import { DispatcherRunner } from '../src/dispatcher-runner';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  scope() {
    return this;
  },
  withContext() {
    return this;
  },
};

for (const scope of ['request', 'attempt', 'stream'] as ResourceLeaseScope[]) {
  test(`${scope} cleanup survives a real throw-immediately logger and preserves acquisition failure`, async () => {
    const calls: string[] = [];
    const acquisitionError = new Error('original acquisition failure');
    const throwingLogger = createLogger({
      console: false,
      failurePolicy: 'throw-immediately',
      sinks: [
        {
          name: 'failed-diagnostics',
          write() {
            throw new Error('diagnostic sink failed');
          },
        },
      ],
    });
    const host = {
      requestId: 'cleanup',
      logger: throwingLogger,
      resourceLeases: [1, 2, 3].map((id) => () => {
        if (id === 3) throw acquisitionError;
        return {
          kind: 'allow' as const,
          lease: {
            release() {
              calls.push(`release:${id}`);
              if (id === 2) throw new Error('release failed');
            },
            finalize() {
              calls.push(`finalize:${id}`);
              if (id === 2) throw new Error('finalize failed');
            },
          },
        };
      }),
    };
    await expect(acquireResourceLeases(host, { requestId: 'cleanup', scope, state: {} })).rejects.toBe(
      acquisitionError,
    );
    expect(calls).toEqual(['release:2', 'finalize:2', 'release:1', 'finalize:1']);
    expect(throwingLogger.runtime.failures.length).toBeGreaterThan(0);
  });
}

for (const failure of [null, undefined]) {
  for (const loggerThrows of [false, true]) {
    test(`consumer cancellation releases all scopes when recorder throws ${failure}; logger throws=${loggerThrows}`, async () => {
      const calls: string[] = [];
      const events: GatewayEvent[] = [];
      const provider = { id: 'mock', name: 'mock' };
      const runner = new DispatcherRunner({
        providers: new Map([['mock', provider]]),
        groups: new Map([['chat', { id: 'chat', members: [{ provider: 'mock', model: 'model' }] }]]),
        dispatchers: new Map([['default', new DefaultDispatcher()]]),
        logger: loggerThrows
          ? createLogger({
              console: false,
              failurePolicy: 'throw-immediately',
              sinks: [
                {
                  name: 'failed-recorder-diagnostics',
                  write(record) {
                    if (record.level === 'warn') throw new Error('diagnostic sink failed');
                  },
                },
              ],
            })
          : logger,
        resourceLeases: [1, 2].map((id) => (context) => ({
          kind: 'allow',
          lease: {
            release() {
              calls.push(`release:${context.scope}:${id}`);
            },
            finalize() {
              calls.push(`finalize:${context.scope}:${id}`);
            },
          },
        })),
        recorders: [
          (event) => {
            if (event.type === 'request:end') throw failure;
          },
          (event) => {
            events.push(event);
          },
        ],
      });
      const stream = runner.dispatchStream('chat', 'language', async function* () {
        yield 'first';
        yield 'second';
      });
      expect((await stream.next()).value).toBe('first');
      expect((await stream.return()).done).toBe(true);
      await stream.return();
      expect(calls).toEqual(
        ['attempt', 'stream', 'request'].flatMap((scope) => [
          `release:${scope}:2`,
          `finalize:${scope}:2`,
          `release:${scope}:1`,
          `finalize:${scope}:1`,
        ]),
      );
      expect(events.filter((event) => event.type === 'request:end')).toHaveLength(1);
      expect(events.find((event) => event.type === 'request:end')?.terminalState).toBe('cancelled');
    });
  }
}
