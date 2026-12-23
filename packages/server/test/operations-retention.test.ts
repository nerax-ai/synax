import { expect, test } from 'bun:test';
import { OperationRegistry } from '../src/operations';

test('terminal history is bounded by count and age, without losing running operations', () => {
  let now = 0;
  const registry = new OperationRegistry({ record() {}, now: () => now, terminalLimit: 2, terminalTtlMs: 10 });
  const active = registry.create('config', 'a', 'apply', 'loading');
  const ids = [1, 2, 3].map(i => {
    const op = registry.create('config', String(i), 'apply', 'loading');
    registry.finish(op, 'success');
    return op.operationId;
  });
  expect(registry.cancel(ids[0]).status).toBe('not_found');
  expect(registry.getTerminalResult(ids[1])).toBe('success');
  now = 10;
  expect(registry.cancel(ids[2]).status).toBe('not_found');
  expect(registry.cancel(active.operationId).status).toBe('accepted');
});
