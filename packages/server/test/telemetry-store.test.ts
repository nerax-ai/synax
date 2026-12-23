import { describe, expect, test } from 'bun:test';
import { InMemoryTelemetryStore } from '../src/telemetry-store';
import type { GatewayEvent } from '@synax-ai/sdk';

function event(input: Partial<GatewayEvent>): GatewayEvent {
  return {
    type: 'request:end',
    timestamp: Date.now(),
    requestId: 'req-1',
    ...input,
  };
}

describe('InMemoryTelemetryStore', () => {
  test('stores and filters recent events', () => {
    const store = new InMemoryTelemetryStore();
    store.append(event({ requestId: 'req-1', groupId: 'coding', resolvedProvider: 'openai' }));
    store.append(event({ requestId: 'req-2', groupId: 'chat', resolvedProvider: 'anthropic' }));

    const result = store.query({ groupId: 'coding' });

    expect(result.events).toHaveLength(1);
    expect(result.events[0].requestId).toBe('req-1');
    expect(result.coverage.isPartial).toBe(false);
  });

  test('returns cursor ordered events for follow mode', () => {
    const store = new InMemoryTelemetryStore();
    const first = store.append(event({ requestId: 'req-1' }));
    store.append(event({ requestId: 'req-2' }));

    const result = store.query({ cursor: String(first.sequence) });

    expect(result.events.map((item) => item.requestId)).toEqual(['req-2']);
    expect(result.nextCursor).toBe(String(result.events[0].sequence));
  });

  test('newest-first nextCursor does not replay returned events', () => {
    const store = new InMemoryTelemetryStore();
    store.append(event({ requestId: 'req-1' }));
    store.append(event({ requestId: 'req-2' }));

    const firstPage = store.query({ limit: 2 });
    const follow = store.query({ cursor: firstPage.nextCursor });

    expect(firstPage.events.map((item) => item.requestId)).toEqual(['req-2', 'req-1']);
    expect(follow.events).toHaveLength(0);
  });

  test('retains events in order after ring buffer wraps', () => {
    const store = new InMemoryTelemetryStore({ maxEvents: 2 });
    store.append(event({ requestId: 'req-1', timestamp: 1 }));
    store.append(event({ requestId: 'req-2', timestamp: 2 }));
    store.append(event({ requestId: 'req-3', timestamp: 3 }));

    const result = store.query({ since: 0 });

    expect(result.events.map((item) => item.requestId)).toEqual(['req-2', 'req-3']);
    expect(result.coverage.oldestAvailableAt).toBe(2);
    expect(result.coverage.newestAvailableAt).toBe(3);
    expect(result.coverage.droppedCount).toBe(1);
  });

  test('normalizes invalid retention sizes', () => {
    const store = new InMemoryTelemetryStore({ maxEvents: -1 });
    store.append(event({ requestId: 'req-1' }));

    const result = store.query();

    expect(store.getMaxEvents()).toBe(1000);
    expect(result.events).toHaveLength(1);
  });

  test('reports partial coverage after retention drops events', () => {
    const store = new InMemoryTelemetryStore({ maxEvents: 1 });
    const first = store.append(event({ requestId: 'req-1', timestamp: 1 }));
    store.append(event({ requestId: 'req-2', timestamp: 2 }));

    const result = store.query({ cursor: String(first.sequence) });

    expect(result.events.map((item) => item.requestId)).toEqual(['req-2']);
    expect(result.coverage.droppedCount).toBe(1);
    expect(result.coverage.isPartial).toBe(true);
  });

  test('groups request attempt details', () => {
    const store = new InMemoryTelemetryStore();
    store.append(event({ type: 'request:start', requestId: 'req-1' }));
    store.append(event({ type: 'attempt:end', requestId: 'req-1', attemptId: 'req-1:0' }));

    const detail = store.getRequest('req-1');

    expect(detail.events).toHaveLength(2);
    expect(detail.attempts['req-1:0']).toHaveLength(1);
  });
});

test('the final store owns the cursor across interleaved management and gateway streams', () => {
  const store = new InMemoryTelemetryStore({ maxEvents: 4 });
  store.append(event({ type: 'operation' }));
  const cursor = store.query().nextCursor;
  store.append(event({ type: 'request:start', sequence: 1 }));
  store.append(event({ type: 'operation' }));
  store.append(event({ type: 'request:end', sequence: 2 }));
  const first = store.query({ cursor, limit: 2 });
  expect(first.events.map(e => e.sequence)).toEqual([2, 3]);
  expect(store.query({ cursor: first.nextCursor }).events.map(e => e.sequence)).toEqual([4]);
});
