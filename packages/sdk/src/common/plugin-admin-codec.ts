import { isJsonValue, validateSchemaDefinition, type JsonObject } from '@nerax-ai/plugin/contracts';
import { parseSynaxPluginId } from './plugin-context';
import type {
  PluginAdminAction,
  PluginAdminCatalogEntry,
  PluginAdminDescriptor,
  PluginAdminDiagnostic,
  PluginAdminError,
  PluginAdminLock,
  PluginAdminLockEntry,
  PluginAdminOperation,
  PluginAdminPluginSnapshot,
  PluginAdminResult,
  PluginAdminResultAction,
  PluginAdminSnapshot,
  PluginAdminSourceInspection,
} from './plugin-admin';

const actionTypes = [
  'plugin.install',
  'plugin.enable',
  'plugin.disable',
  'plugin.configure',
  'plugin.refresh',
  'plugin.retry',
  'plugin.uninstall',
  'lock.apply',
  'snapshot.get',
  'operation.query',
  'operation.wait',
  'operation.cancel',
  'catalog.list',
  'descriptor.list',
  'source.inspect',
  'lock.export',
] as const;

const errorCodes: readonly PluginAdminError['code'][] = [
  'forbidden',
  'invalid_request',
  'not_found',
  'revision_conflict',
  'observation_timeout',
  'subscription_limit',
  'transport_security',
  'operation_failed',
  'internal',
];

const actualStates = [
  'absent',
  'installed',
  'pending',
  'activating',
  'active',
  'replacing',
  'stopping',
  'failed',
  'stuck',
] as const;

const operationStatuses = ['running', 'succeeded', 'pending', 'failed', 'stuck', 'cancelled'] as const;

export function decodePluginAdminAction(value: unknown): PluginAdminAction {
  const input = record(value, 'PluginAdminAction');
  const type = actionType(input.type);
  const expectedRevision = optionalInteger(input.expectedRevision, 'expectedRevision', 0);
  switch (type) {
    case 'plugin.install':
      return compact({
        type,
        source: nonEmptyString(input.source, 'source'),
        enabled: optionalBoolean(input.enabled, 'enabled'),
        configuration: optionalJsonObject(input.configuration, 'configuration'),
        expectedRevision,
      });
    case 'plugin.enable':
    case 'plugin.disable':
    case 'plugin.refresh':
    case 'plugin.retry':
    case 'plugin.uninstall':
      return compact({ type, pluginId: pluginId(input.pluginId), expectedRevision });
    case 'plugin.configure':
      return compact({
        type,
        pluginId: pluginId(input.pluginId),
        configuration: jsonObject(input.configuration, 'configuration'),
        expectedRevision,
      });
    case 'lock.apply':
      return compact({ type, lock: decodeLock(input.lock), expectedRevision });
    case 'snapshot.get':
    case 'catalog.list':
    case 'lock.export':
      return { type };
    case 'operation.query':
    case 'operation.cancel':
      return { type, operationId: nonEmptyString(input.operationId, 'operationId') };
    case 'operation.wait':
      return compact({
        type,
        operationId: nonEmptyString(input.operationId, 'operationId'),
        timeoutMs: optionalInteger(input.timeoutMs, 'timeoutMs', 1),
      });
    case 'descriptor.list': {
      const contributionType = optionalString(input.contributionType, 'contributionType');
      return compact({ type, contributionType });
    }
    case 'source.inspect':
      return { type, source: nonEmptyString(input.source, 'source') };
  }
}

export function decodePluginAdminResult(value: unknown): PluginAdminResult {
  const input = record(value, 'PluginAdminResult');
  if (typeof input.ok !== 'boolean') invalid('PluginAdminResult.ok must be a boolean');
  if (input.ok === false) {
    const action = resultAction(input.action);
    assertError(input.error);
    return structuredClone(input) as PluginAdminResult;
  }
  const action = actionType(input.action);
  assertPayload(action, input.data);
  return structuredClone(input) as PluginAdminResult;
}

export function pluginAdminResultAction(value: unknown): PluginAdminResultAction {
  if (!isRecord(value)) return 'unknown';
  const type = value.type;
  return isPluginAdminActionType(type) ? type : 'unknown';
}

export function isPluginAdminActionType(value: unknown): value is PluginAdminAction['type'] {
  return typeof value === 'string' && (actionTypes as readonly string[]).includes(value);
}

function assertPayload(action: PluginAdminAction['type'], value: unknown): void {
  switch (action) {
    case 'plugin.install':
    case 'plugin.enable':
    case 'plugin.disable':
    case 'plugin.configure':
    case 'plugin.refresh':
    case 'plugin.retry':
    case 'plugin.uninstall':
      assertMutation(value);
      return;
    case 'lock.apply':
      assertLockApply(value);
      return;
    case 'snapshot.get':
      assertSnapshot(value);
      return;
    case 'operation.query':
    case 'operation.wait':
      assertOperation(value);
      return;
    case 'operation.cancel':
      assertCancelled(value);
      return;
    case 'catalog.list':
      array(value, 'catalog').forEach(assertCatalogEntry);
      return;
    case 'descriptor.list':
      array(value, 'descriptors').forEach(assertDescriptor);
      return;
    case 'source.inspect':
      assertSourceInspection(value);
      return;
    case 'lock.export':
      decodeLock(value);
      return;
  }
}

function assertMutation(value: unknown): void {
  const input = record(value, 'mutation result');
  if (input.accepted === true) {
    integer(input.desiredRevision, 'desiredRevision', 0);
    nonEmptyString(input.managerEpoch, 'managerEpoch');
    nonEmptyString(input.operationId, 'operationId');
    assertGenerationRecord(input.targetGenerations, 'targetGenerations');
    return;
  }
  if (input.accepted === false) {
    integer(input.currentRevision, 'currentRevision', 0);
    assertSnapshot(input.conflict);
    return;
  }
  invalid('mutation result.accepted must be a boolean');
}

function assertLockApply(value: unknown): void {
  const input = record(value, 'lock apply result');
  if (typeof input.applied !== 'boolean') invalid('lock apply result.applied must be a boolean');
  optionalInteger(input.desiredRevision, 'desiredRevision', 0);
  optionalString(input.operationId, 'operationId');
}

function assertCancelled(value: unknown): void {
  const input = record(value, 'cancel result');
  if (typeof input.cancelled !== 'boolean') invalid('cancel result.cancelled must be a boolean');
  nonEmptyString(input.managerEpoch, 'managerEpoch');
}

function assertSnapshot(value: unknown): asserts value is PluginAdminSnapshot {
  const input = record(value, 'snapshot');
  nonEmptyString(input.managerEpoch, 'managerEpoch');
  integer(input.desiredRevision, 'desiredRevision', 0);
  integer(input.watermark, 'watermark', 0);
  const plugins = record(input.plugins, 'plugins');
  for (const [id, plugin] of Object.entries(plugins)) {
    pluginId(id);
    assertPluginSnapshot(plugin, id);
  }
  if (input.operations !== undefined) {
    for (const operation of Object.values(record(input.operations, 'operations'))) assertOperation(operation);
  }
}

function assertPluginSnapshot(value: unknown, key: string): asserts value is PluginAdminPluginSnapshot {
  const input = record(value, `plugins.${key}`);
  const id = pluginId(input.id);
  if (id !== key) invalid(`plugins.${key}.id must match its map key`);
  enumValue(input.state, actualStates, `plugins.${key}.state`);
  optionalString(input.version, `plugins.${key}.version`);
  optionalInteger(input.desiredRevision, `plugins.${key}.desiredRevision`, 0);
  optionalInteger(input.generation, `plugins.${key}.generation`, 0);
  optionalBoolean(input.degraded, `plugins.${key}.degraded`);
  if (input.contributions !== undefined) {
    for (const item of array(input.contributions, `plugins.${key}.contributions`)) {
      const contribution = record(item, 'contribution');
      nonEmptyString(contribution.type, 'contribution.type');
      nonEmptyString(contribution.id, 'contribution.id');
    }
  }
  if (input.diagnostic !== undefined) assertDiagnostic(input.diagnostic);
}

function assertOperation(value: unknown): asserts value is PluginAdminOperation {
  const input = record(value, 'operation');
  nonEmptyString(input.id, 'operation.id');
  nonEmptyString(input.managerEpoch, 'operation.managerEpoch');
  array(input.affectedPluginIds, 'operation.affectedPluginIds').forEach(pluginId);
  enumValue(input.status, operationStatuses, 'operation.status');
  integer(input.desiredRevision, 'operation.desiredRevision', 0);
  assertGenerationRecord(input.targetGenerations, 'operation.targetGenerations');
  if (input.diagnostic !== undefined) assertDiagnostic(input.diagnostic);
}

function assertDescriptor(value: unknown): asserts value is PluginAdminDescriptor {
  const input = record(value, 'descriptor');
  const owner = pluginId(input.pluginId);
  const contributionId = nonEmptyString(input.contributionId, 'descriptor.contributionId');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(contributionId)) invalid('descriptor.contributionId is invalid');
  if (input.canonicalId !== `${owner}/${contributionId}`) invalid('descriptor.canonicalId is not canonical');
  nonEmptyString(input.type, 'descriptor.type');
  if (typeof input.executable !== 'boolean') invalid('descriptor.executable must be a boolean');
  optionalString(input.displayName, 'descriptor.displayName');
  optionalString(input.description, 'descriptor.description');
  if (input.schema !== undefined && !validateSchemaDefinition(input.schema).ok) invalid('descriptor.schema is invalid');
  optionalJsonObject(input.defaultOptions, 'descriptor.defaultOptions');
  optionalJsonObject(input.metadata, 'descriptor.metadata');
  enumValue(input.pluginState, [...actualStates, 'not_installed'] as const, 'descriptor.pluginState');
  if (typeof input.resolvable !== 'boolean') invalid('descriptor.resolvable must be a boolean');
}

function assertCatalogEntry(value: unknown): asserts value is PluginAdminCatalogEntry {
  const input = record(value, 'catalog entry');
  pluginId(input.id);
  nonEmptyString(input.name, 'catalog.name');
  nonEmptyString(input.version, 'catalog.version');
  enumValue(input.state, [...actualStates, 'not_installed'] as const, 'catalog.state');
  if (typeof input.enabled !== 'boolean') invalid('catalog.enabled must be a boolean');
  nonEmptyString(input.candidateFingerprint, 'catalog.candidateFingerprint');
  if (input.integrity !== undefined && !isJsonValue(input.integrity)) invalid('catalog.integrity must be JSON');
  if (typeof input.portable !== 'boolean') invalid('catalog.portable must be a boolean');
}

function assertSourceInspection(value: unknown): asserts value is PluginAdminSourceInspection {
  const input = record(value, 'source inspection');
  pluginId(input.id);
  nonEmptyString(input.name, 'source.name');
  nonEmptyString(input.version, 'source.version');
  array(input.descriptors, 'source.descriptors').forEach(assertDescriptor);
}

function decodeLock(value: unknown): PluginAdminLock {
  const input = record(value, 'lock');
  if (input.lockfileVersion !== 1) invalid('lock.lockfileVersion must be 1');
  integer(input.revision, 'lock.revision', 0);
  nonEmptyString(input.generatedAt, 'lock.generatedAt');
  const plugins = array(input.plugins, 'lock.plugins');
  plugins.forEach(assertLockEntry);
  return structuredClone(input) as unknown as PluginAdminLock;
}

function assertLockEntry(value: unknown): asserts value is PluginAdminLockEntry {
  const input = record(value, 'lock entry');
  pluginId(input.id);
  nonEmptyString(input.version, 'lock entry.version');
  if (typeof input.enabled !== 'boolean') invalid('lock entry.enabled must be a boolean');
  optionalJsonObject(input.configuration, 'lock entry.configuration');
  jsonObject(input.manifest, 'lock entry.manifest');
  jsonObject(input.locator, 'lock entry.locator');
  nonEmptyString(input.candidateFingerprint, 'lock entry.candidateFingerprint');
  if (input.integrity !== undefined && !isJsonValue(input.integrity)) invalid('lock entry.integrity must be JSON');
}

function assertError(value: unknown): asserts value is PluginAdminError {
  const input = record(value, 'PluginAdminResult.error');
  enumValue(input.code, errorCodes, 'error.code');
  nonEmptyString(input.message, 'error.message');
  if (typeof input.retryable !== 'boolean') invalid('error.retryable must be a boolean');
}

function assertDiagnostic(value: unknown): asserts value is PluginAdminDiagnostic {
  const input = record(value, 'diagnostic');
  nonEmptyString(input.code, 'diagnostic.code');
  nonEmptyString(input.message, 'diagnostic.message');
  if (typeof input.retryable !== 'boolean') invalid('diagnostic.retryable must be a boolean');
}

function assertGenerationRecord(value: unknown, label: string): void {
  for (const [id, generation] of Object.entries(record(value, label))) {
    pluginId(id);
    integer(generation, `${label}.${id}`, 0);
  }
}

function actionType(value: unknown): PluginAdminAction['type'] {
  if (!isPluginAdminActionType(value)) invalid(`Unknown PluginAdminAction type: ${String(value)}`);
  return value;
}

function resultAction(value: unknown): PluginAdminResultAction {
  if (value === 'unknown' || value === 'subscription.open' || isPluginAdminActionType(value)) return value;
  invalid(`Unknown PluginAdminResult action: ${String(value)}`);
}

function pluginId(value: unknown): string {
  const id = nonEmptyString(value, 'pluginId');
  try {
    return parseSynaxPluginId(id);
  } catch (error) {
    invalid(error instanceof Error ? error.message : String(error));
  }
}

function jsonObject(value: unknown, label: string): JsonObject {
  if (!isRecord(value) || !isJsonValue(value)) invalid(`${label} must be a JSON object`);
  return structuredClone(value) as JsonObject;
}

function optionalJsonObject(value: unknown, label: string): JsonObject | undefined {
  return value === undefined ? undefined : jsonObject(value, label);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(`${label} must be an object`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) invalid(`${label} must be an array`);
  return value;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) invalid(`${label} must be a non-empty string`);
  return value;
}

function optionalString(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : nonEmptyString(value, label);
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') invalid(`${label} must be a boolean`);
  return value;
}

function integer(value: unknown, label: string, minimum: number): number {
  if (!Number.isInteger(value) || (value as number) < minimum) invalid(`${label} must be an integer >= ${minimum}`);
  return value as number;
}

function optionalInteger(value: unknown, label: string, minimum: number): number | undefined {
  return value === undefined ? undefined : integer(value, label, minimum);
}

function enumValue<T extends string>(value: unknown, values: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    invalid(`${label} has an unsupported value: ${String(value)}`);
  }
  return value as T;
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

function invalid(message: string): never {
  throw Object.assign(new Error(`Invalid PluginAdmin contract: ${message}`), { code: 'invalid_request' });
}
