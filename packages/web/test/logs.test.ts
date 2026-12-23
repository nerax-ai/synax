import { test, expect } from 'bun:test';
import { collect, filterRows, logList } from '../src/logs';
import { language } from '../src/i18n';
import { zhCN } from '../src/locales/zh-CN';
const op = { entityKind: 'provider', entityId: 'Main-A', step: 'provider.add', phase: 'starting' };
const start = { timestamp: 10, type: 'operation', operationId: 'a1', operation: { ...op, result: 'running' } };
const end = { ...start, operation: { ...op, result: 'failure' } };
const note = { ...end, type: 'operation:log', log: { level: 'error', message: '<bad>' } };
test('one row per operation and step, terminal result wins ties; latest first', () => {
  const rows = collect([start, note, end, { ...start, operationId: 'b2', timestamp: 11 }]);
  expect(rows.map((r) => r.status)).toEqual(['running', 'failure']);
  expect(rows[1].events).toHaveLength(3);
  expect(collect([end, { ...start, operation: { ...op, step: 'operation.cancel', result: 'accepted' } }])).toHaveLength(
    2,
  );
  expect(collect([start, start].map((e) => ({ ...e, operationId: undefined })))).toHaveLength(2);
});
test('search by localized action, ID, object or message within selected result', () => {
  language.select('en');
  const rows = collect([note, end, start]);
  for (const term of ['Add Provider', 'A1', ' main-a ', 'bad']) expect(filterRows(rows, term, 'error')).toHaveLength(1);
  expect(filterRows(rows, '', 'success')).toHaveLength(0);
  const html = logList(rows);
  expect(html).toContain('&lt;bad&gt;');
  expect(html).not.toContain('<bad>');
});
test('logs without an operation remain searchable', () => {
  const rows = collect([{ type: 'operation:log', timestamp: 1, log: { level: 'warn', message: 'hello' } }]);
  expect(filterRows(rows, 'hello', 'error')).toHaveLength(1);
});

test('localized operation action is searchable in Chinese', () => {
  language.select('zh-CN');
  expect(filterRows(collect([start]), zhCN.status_add + zhCN.status_provider, 'all')).toHaveLength(1);
  language.select('en');
});
