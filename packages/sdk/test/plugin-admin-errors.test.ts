import { test, expect } from 'bun:test';
import { normalizePluginAdminError } from '../src/common/plugin-admin';

test('manager denial from another package copy is still forbidden, never inferred from text', () => {
  const message = 'Manager authorization denied: plugins.observe';
  const denial = Object.assign(new Error(message), { code: 'manager_authorization_denied' });
  expect(normalizePluginAdminError(denial)).toMatchObject({ code: 'forbidden', retryable: false });
  expect(normalizePluginAdminError(new Error(message)).code).toBe('internal');
  expect(normalizePluginAdminError(null).code).toBe('internal');
});
