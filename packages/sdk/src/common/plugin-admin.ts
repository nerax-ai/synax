import { ManagerAuthorizationError } from '@nerax-ai/plugin/contracts';
import {
  type JsonObject,
  type JsonValue,
  type ManagerActualState,
  type ManagerDiagnostic,
  type ManagerOperationStatus,
  type Schema,
} from '@nerax-ai/plugin';
import { redactSecrets } from './redaction';

/*
 * Plugin administration is a shared transport contract. Observation timeouts
 * and error projection must remain identical across every Host adapter.
 */
export async function withPluginAdminObservationTimeout<T>(work: Promise<T>, timeoutMs?: number): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`Observation timed out after ${timeoutMs}ms`), { code: 'observation_timeout' }));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function normalizePluginAdminError(error: unknown): PluginAdminError {
  const source = (error ?? {}) as { code?: string; message?: string };
  let code: PluginAdminError['code'] = 'internal';
  if (error instanceof ManagerAuthorizationError || source.code === 'manager_authorization_denied') code = 'forbidden';
  else if (error instanceof SyntaxError) code = 'invalid_request';
  else if (source.code === 'observation_timeout') code = 'observation_timeout';
  else if (source.code === 'invalid_request') code = 'invalid_request';
  else if (source.code === 'subscription_limit') code = 'subscription_limit';
  else if (source.code === 'transport_security') code = 'transport_security';
  else if (source.code === 'revision_conflict') code = 'revision_conflict';
  else if (source.code === 'operation_failed') code = 'operation_failed';
  else if (/not installed|unknown manager operation|unavailable/i.test(source.message ?? '')) code = 'not_found';
  return {
    code,
    message: String(redactSecrets(source.message ?? 'Plugin administration failed')),
    retryable: code === 'observation_timeout' || code === 'subscription_limit',
  };
}

export const pluginAdminGrants = ['plugins.inspect', 'plugins.observe', 'plugins.manage'] as const;
export type PluginAdminGrant = (typeof pluginAdminGrants)[number];

export interface PluginAdminContext {
  principalId: string;
  grants: PluginAdminGrant[];
  transport: 'direct' | 'http' | 'agent' | 'web' | 'cli';
}

export interface PluginAdminError {
  code:
    | 'forbidden'
    | 'invalid_request'
    | 'not_found'
    | 'revision_conflict'
    | 'observation_timeout'
    | 'subscription_limit'
    | 'transport_security'
    | 'operation_failed'
    | 'internal';
  message: string;
  retryable: boolean;
}

export interface PluginAdminDiagnostic {
  code: string;
  message: string;
  retryable: boolean;
}

export interface PluginAdminPluginSnapshot {
  id: string;
  state: ManagerActualState;
  version?: string;
  desiredRevision?: number;
  generation?: number;
  degraded?: boolean;
  contributions?: Array<{ type: string; id: string }>;
  diagnostic?: PluginAdminDiagnostic;
}

export interface PluginAdminOperation {
  id: string;
  managerEpoch: string;
  affectedPluginIds: string[];
  status: ManagerOperationStatus;
  desiredRevision: number;
  targetGenerations: Record<string, number>;
  diagnostic?: PluginAdminDiagnostic;
}

export interface PluginAdminSnapshot {
  managerEpoch: string;
  desiredRevision: number;
  watermark: number;
  plugins: Record<string, PluginAdminPluginSnapshot>;
  operations?: Record<string, PluginAdminOperation>;
}

export interface PluginAdminDescriptor {
  pluginId: string;
  contributionId: string;
  canonicalId: string;
  type: string;
  executable: boolean;
  displayName?: string;
  description?: string;
  schema?: Schema;
  defaultOptions?: JsonObject;
  metadata?: JsonObject;
  pluginState: ManagerActualState | 'not_installed';
  resolvable: boolean;
}

export interface PluginAdminCatalogEntry {
  id: string;
  name: string;
  version: string;
  state: ManagerActualState | 'not_installed';
  enabled: boolean;
  candidateFingerprint: string;
  integrity?: JsonValue;
  portable: boolean;
}

export interface PluginAdminSourceInspection {
  id: string;
  name: string;
  version: string;
  descriptors: PluginAdminDescriptor[];
}

export interface PluginAdminLockEntry {
  id: string;
  version: string;
  enabled: boolean;
  configuration?: JsonObject;
  manifest: JsonObject;
  locator: JsonObject;
  candidateFingerprint: string;
  integrity?: JsonValue;
}

export interface PluginAdminLock {
  lockfileVersion: 1;
  revision: number;
  generatedAt: string;
  plugins: PluginAdminLockEntry[];
}

export type PluginAdminAction =
  | { type: 'plugin.install'; source: string; enabled?: boolean; configuration?: JsonObject; expectedRevision?: number }
  | { type: 'plugin.enable'; pluginId: string; expectedRevision?: number }
  | { type: 'plugin.disable'; pluginId: string; expectedRevision?: number }
  | { type: 'plugin.configure'; pluginId: string; configuration: JsonObject; expectedRevision?: number }
  | { type: 'plugin.refresh'; pluginId: string; expectedRevision?: number }
  | { type: 'plugin.retry'; pluginId: string; expectedRevision?: number }
  | { type: 'plugin.uninstall'; pluginId: string; expectedRevision?: number }
  | { type: 'lock.apply'; lock: PluginAdminLock; expectedRevision?: number }
  | { type: 'snapshot.get' }
  | { type: 'operation.query'; operationId: string }
  | { type: 'operation.wait'; operationId: string; timeoutMs?: number }
  | { type: 'operation.cancel'; operationId: string }
  | { type: 'catalog.list' }
  | { type: 'descriptor.list'; contributionType?: string }
  | { type: 'source.inspect'; source: string }
  | { type: 'lock.export' };

export interface PluginAdminMutationAccepted {
  accepted: true;
  desiredRevision: number;
  managerEpoch: string;
  operationId: string;
  targetGenerations: Record<string, number>;
}

export interface PluginAdminMutationConflict {
  accepted: false;
  currentRevision: number;
  conflict: PluginAdminSnapshot;
}

export type PluginAdminPayload =
  | PluginAdminMutationAccepted
  | PluginAdminMutationConflict
  | PluginAdminSnapshot
  | PluginAdminOperation
  | PluginAdminDescriptor[]
  | PluginAdminCatalogEntry[]
  | PluginAdminSourceInspection
  | PluginAdminLock
  | { cancelled: boolean; managerEpoch: string }
  | { applied: boolean; desiredRevision?: number; operationId?: string };

export type PluginAdminResult =
  | { ok: true; action: PluginAdminAction['type']; data: PluginAdminPayload }
  | { ok: false; action: PluginAdminResultAction; error: PluginAdminError };

export type PluginAdminResultAction = PluginAdminAction['type'] | 'subscription.open' | 'unknown';

export interface PluginAdminEvent {
  kind: 'state' | 'diagnostic' | 'operation' | 'reconcile';
  desiredRevision: number;
  managerEpoch: string;
  affectedPluginIds: string[];
  pluginId?: string;
  operationId?: string;
  generation?: number;
  state?: ManagerActualState;
  outcome?: string;
  diagnostic?: PluginAdminDiagnostic;
}

export type PluginAdminEventDelivery =
  | { type: 'event'; cursor: number; value: PluginAdminEvent }
  | { type: 'gap'; afterCursor: number; watermark: number };

export interface PluginAdminSubscription extends AsyncIterableIterator<PluginAdminEventDelivery> {
  return(): Promise<IteratorResult<PluginAdminEventDelivery>>;
}

export interface PluginAdminService {
  execute(action: PluginAdminAction, context: PluginAdminContext): Promise<PluginAdminResult>;
  subscribe(
    input: { afterCursor?: number; capacity?: number },
    context: PluginAdminContext,
  ): Promise<PluginAdminSubscription>;
}

export interface PluginPendingRestartState {
  state: 'pending_restart';
  desiredRevision: number;
  pendingConfigurationRevision: number;
  activeInstanceId?: string;
  effectiveConfigurationStatus: 'active_previous' | 'unavailable';
  restartOwner: 'synax-server';
  restartAction: 'restart';
  confirmation: 'pending' | 'applied' | 'failed';
  failure?: PluginAdminError;
}

export function isPluginAdminGrant(value: unknown): value is PluginAdminGrant {
  return typeof value === 'string' && (pluginAdminGrants as readonly string[]).includes(value);
}

export function pluginAdminDiagnostic(value: ManagerDiagnostic | undefined): PluginAdminDiagnostic | undefined {
  return value ? { code: value.code, message: value.message, retryable: value.retryable } : undefined;
}
