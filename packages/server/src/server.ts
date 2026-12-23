import { mountProviderModels } from './provider-models';
import { modelList } from './model-config';
import { isDeepStrictEqual } from 'node:util';
import { readBoundedJson } from './managed-http';
import { cancelChecks, checkInput, checkMember } from './checks';
import { costQuery, costs, priceAtStart } from './costs';
import { diagnosticQuery, inspect } from './diagnostics';
import {
  createAuthorizationPolicy,
  Synax,
  SynaxPluginAdminService,
  type SynaxHostedContribution,
} from '@synax-ai/core';
import { parseSynaxContributionReference, redactSecrets } from '@synax-ai/sdk';
import type {
  ApiContext,
  ApiPlugin,
  Endpoint,
  EndpointContext,
  GroupConfig,
  PluginAdminContext,
  PluginAdminService,
  ProviderConfig,
} from '@synax-ai/sdk';
import type { ConfigStore, ServerConfig, EndpointConfig } from './types';
import {
  createFilesystemPluginRegistry,
  createFilesystemPluginSecretsBackend,
  type PluginRegistry,
  type PluginSecretsBackend,
} from '@nerax-ai/plugin';
import { getLogger, type Logger } from '@nerax-ai/logger';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { summarizeAnalytics, buildAnalyticsSeries } from './analytics';
import { InMemoryTelemetryStore } from './telemetry-store';
import { err, ok, safeErrorMessage } from './http';
import { managementAllowed, pluginAdminGrantIsCurrent, resolveCallerIdentity } from './security';
import { matchesOperationQuery, parseAnalyticsWindow, parseOperationQuery, parseTelemetryQuery } from './query';
import { SERVER_VERSION } from './version';
import { getStartupTimeoutMs } from './startup';
import { isOperationCancelled, OperationRegistry } from './operations';
import { mountPluginAdminHttp } from './plugin-admin-http';
import {
  bootstrapSynaxPlugins,
  ensureSynaxRuntimeIdentity,
  type SynaxRuntimeIdentityOptions,
} from './plugin-bootstrap';
import {
  assertEndpointPathAvailable,
  mountSynaxRouteSlot,
  normalizeBasePath,
  PluginRouteConflictError,
  SynaxRouteSlot,
} from './route-slot';

export { resolveCallerIdentity } from './security';

export interface ServerOptions {
  configStore: ConfigStore;
  logger?: Logger;
  telemetryStore?: InMemoryTelemetryStore;
  registry?: PluginRegistry;
  registryOwnership?: 'owned' | 'borrowed';
  pluginAdminService?: PluginAdminService;
  secretsBackend?: PluginSecretsBackend;
  runtimeIdentity?: SynaxRuntimeIdentityOptions;
}

export interface SynaxServerBindings {
  remoteAddress?: string | null;
}

const PUBLIC_API_PATHS = new Set(['/api/models', '/api/model-catalog']);
export async function createServer(options: ServerOptions) {
  const { configStore, logger } = options;
  const config = await configStore.getConfig();
  const log: Logger = logger ?? getLogger('synax');
  const telemetryStore = options.telemetryStore ?? new InMemoryTelemetryStore(config.telemetry);
  const pluginLoadTimeoutMs = getStartupTimeoutMs(config, 'pluginLoad');
  const runtime = await ensureSynaxRuntimeIdentity(configStore, config, options.runtimeIdentity);
  const registryOwnership = options.registry ? (options.registryOwnership ?? 'borrowed') : 'owned';
  const appName = config.appName ?? 'synax';
  const registry =
    options.registry ??
    createFilesystemPluginRegistry({
      appName,
      runtimeDomainId: runtime.runtimeDomainId,
      secretsBackend:
        options.secretsBackend ??
        createFilesystemPluginSecretsBackend({ appName, runtimeDomainId: runtime.runtimeDomainId }),
      logger: log,
    });
  let startupSynax: Synax | undefined;
  let startupEvents: Awaited<ReturnType<PluginRegistry['subscribe']>> | undefined;
  try {
    await registry.start();
    const bootstrapContext: PluginAdminContext = {
      principalId: 'synax-bootstrap',
      grants: ['plugins.inspect', 'plugins.observe', 'plugins.manage'],
      transport: 'direct',
    };
    const adminService =
      options.pluginAdminService ??
      new SynaxPluginAdminService({
        registry,
        limits: config.management?.pluginSubscriptions,
        authorize: async (context, grant) => pluginAdminGrantIsCurrent(context, await configStore.getConfig(), grant),
      });
    const bootstrap = await bootstrapSynaxPlugins({
      registry,
      configStore,
      config,
      runtime,
      timeoutMs: pluginLoadTimeoutMs,
      context: bootstrapContext,
    });
    if (bootstrap.state === 'failed') {
      log.warn(`[server] plugin bootstrap failed; administration remains available: ${bootstrap.error}`);
    }

    const synax = new Synax({
      logger: log,
      registry,
      providers: [],
      groups: config.groups ?? [],
      policies: config.authorization ? [createAuthorizationPolicy(config.authorization)] : undefined,
      recorders: [
        (event) => {
          priceAtStart(telemetryStore.append(event), synax, config.prices);
        },
      ],
      factoryTimeoutMs: getStartupTimeoutMs(config, 'providerLoad'),
      allowLoopbackEgress: config.network?.allowLoopbackPluginEgress,
    });
    startupSynax = synax;
    for (const p of config.providers ?? []) {
      try {
        if (p.models !== undefined && !modelList.safeParse(p.models).success) throw Error('invalid_models');
        await synax.addProvider(p);
      } catch (error) {
        const reason = safeErrorMessage(error);
        synax.markProviderFailed(p.id, reason);
        log.warn(`[server] provider failed to load: ${p.id}: ${reason}`);
      }
    }

    const app = new Hono<{ Bindings: SynaxServerBindings }>();
    app.onError((error, c) => {
      const message = safeErrorMessage(error);
      log.error(`[server] unhandled route error: ${message}`);
      return c.json(err(message), (error as { code?: string }).code === 'transport_security' ? 403 : 500);
    });

    const operations = new OperationRegistry({
      record: (event) => telemetryStore.append(event),
      sanitizeError: safeErrorMessage,
    });
    const routeSlots = new Map<string, SynaxRouteSlot>();
    const endpointSlotByReference = new Map<string, SynaxRouteSlot>();
    const endpointHandles = new Map<string, SynaxHostedContribution<Endpoint>>();
    const apiSlotByReference = new Map<string, SynaxRouteSlot>();
    const apiHandles = new Map<string, SynaxHostedContribution<ApiPlugin>>();
    let pendingConfigurationRevision = 0;
    let endpointAddTail: Promise<void> = Promise.resolve();

    app.use('/api/models', cors());
    app.use('/api/model-catalog', cors());
    app.use('/api/*', async (c, next) => {
      const path = new URL(c.req.url).pathname;
      if ((PUBLIC_API_PATHS.has(path) && ['GET', 'HEAD'].includes(c.req.method)) || path.startsWith('/api/plugins/')) {
        return next();
      }
      if (!managementAllowed(c, await configStore.getConfig())) {
        return c.json(err('Management API is local-only by default'), 403);
      }
      return next();
    });
    mountPluginAdminHttp(app, { service: adminService, configStore });
    app.get('/health', (c) => c.json({ status: 'ok', version: SERVER_VERSION }));

    // Config API
    app.get('/api/config', async (c) => c.json(ok(redactSecrets(await configStore.getConfig()))));

    mountProviderModels(app, configStore, synax, operations);
    // Provider API
    app.get('/api/providers', async (c) => {
      const cfg = await configStore.getConfig();
      return c.json(ok(redactSecrets(cfg.providers || [])));
    });
    app.post('/api/providers', async (c) => {
      const body = await c.req.json<ProviderConfig>();
      if (!body.id || !body.use) return c.json(err('id and use required'), 400);
      if (body.models !== undefined && !modelList.safeParse(body.models).success)
        return c.json(err('invalid_models'), 400);
      if ((await configStore.getConfig()).providers?.some((p) => p.id === body.id))
        return c.json(err('provider_exists'), 409);
      const operation = operations.create('provider', body.id, 'provider.add', 'starting');
      try {
        await synax.addProvider(body, { signal: operation.signal });
        operation.throwIfCancelled();
      } catch (error) {
        if (isOperationCancelled(error)) {
          operation.finishCancelled();
          return c.json(err('Operation cancelled', { operationId: operation.operationId, result: 'cancelled' }), 409);
        }
        const reason = safeErrorMessage(error);
        synax.markProviderFailed(body.id, reason);
        operation.fail('starting', reason);
        return c.json(err(`Provider failed to load: ${reason}`), 400);
      }
      try {
        operation.throwIfCancelled();
        await configStore.addProvider(body);
        operation.throwIfCancelled();
      } catch (error) {
        if (isOperationCancelled(error)) {
          operation.finishCancelled();
          synax.markProviderFailed(body.id, 'Operation cancelled');
          await configStore.removeProvider(body.id).catch(() => false);
          return c.json(err('Operation cancelled', { operationId: operation.operationId, result: 'cancelled' }), 409);
        }
        const reason = safeErrorMessage(error);
        synax.markProviderFailed(body.id, reason);
        operation.fail('starting', `Provider config was not persisted: ${reason}`);
        return c.json(err(`Provider config was not persisted: ${reason}`), 500);
      }
      operation.succeed('starting', 'Provider added');
      return c.json(ok({ message: 'Provider added', operationId: operation.operationId }));
    });
    app.put('/api/providers/:id', async (c) => {
      const body = await c.req.json<ProviderConfig>();
      if (body.id && body.id !== c.req.param('id')) return c.json(err('Provider id cannot differ from path id'), 400);
      body.id = c.req.param('id');
      const cfg = await configStore.getConfig();
      const previous = cfg.providers?.find((provider) => provider.id === c.req.param('id'));
      if (!previous) return c.json(err('Provider not found'), 404);
      if (body.models !== undefined && !isDeepStrictEqual(body.models, previous.models ?? []))
        return c.json(err('use_provider_models'), 409);
      if (previous.models !== undefined) {
        if (!modelList.safeParse(previous.models).success) return c.json(err('invalid_models'), 400);
        body.models = previous.models;
      }
      const operation = operations.create('provider', body.id, 'provider.update', 'reconfiguring');
      try {
        cancelChecks(synax, { provider: body.id });
        await synax.updateProvider(body, { signal: operation.signal });
        operation.throwIfCancelled();
      } catch (error) {
        if (isOperationCancelled(error)) {
          operation.finishCancelled();
          await synax.updateProvider(previous).catch((rollbackError) => {
            synax.markProviderFailed(
              body.id,
              `Operation cancelled; rollback failed: ${safeErrorMessage(rollbackError)}`,
            );
          });
          return c.json(err('Operation cancelled', { operationId: operation.operationId, result: 'cancelled' }), 409);
        }
        const reason = safeErrorMessage(error);
        synax.markProviderFailed(body.id, reason);
        operation.fail('reconfiguring', reason);
        return c.json(err(`Provider failed to load: ${reason}`), 400);
      }
      try {
        operation.throwIfCancelled();
        await configStore.updateProvider(c.req.param('id'), body);
        operation.throwIfCancelled();
      } catch (error) {
        const reason = safeErrorMessage(error);
        try {
          await synax.updateProvider(previous);
        } catch (rollbackError) {
          synax.markProviderFailed(
            body.id,
            `Provider config was not persisted: ${reason}; rollback failed: ${safeErrorMessage(rollbackError)}`,
          );
        }
        if (isOperationCancelled(error)) {
          operation.finishCancelled();
          await configStore.updateProvider(c.req.param('id'), previous).catch(() => false);
          return c.json(err('Operation cancelled', { operationId: operation.operationId, result: 'cancelled' }), 409);
        }
        operation.fail('reconfiguring', `Provider config was not persisted: ${reason}`);
        return c.json(err(`Provider config was not persisted: ${reason}`), 500);
      }
      operation.succeed('reconfiguring', 'Provider updated');
      return c.json(ok({ message: 'Provider updated', operationId: operation.operationId }));
    });
    app.delete('/api/providers/:id', async (c) => {
      const providerId = c.req.param('id');
      const operation = operations.create('provider', providerId, 'provider.remove', 'removing');
      const cfg = await configStore.getConfig();
      const previous = (cfg.providers ?? []).find((provider) => provider.id === providerId);
      if (!previous) {
        operation.fail('removing', 'Provider not found');
        return c.json(err('Provider not found'), 404);
      }
      const dependentGroups = (cfg.groups ?? [])
        .filter((group) => group.members.some((member) => member.provider === providerId))
        .map((group) => group.id);
      if (dependentGroups.length > 0) {
        const reason = `Provider is still used by groups: ${dependentGroups.join(', ')}`;
        operation.fail('removing', reason);
        return c.json(err(reason, { groups: dependentGroups }), 409);
      }
      let removedConfig = false;
      try {
        operation.throwIfCancelled();
        const removed = await configStore.removeProvider(providerId);
        if (!removed) {
          operation.fail('removing', 'Provider not found');
          return c.json(err('Provider not found'), 404);
        }
        removedConfig = true;
        operation.throwIfCancelled();
      } catch (error) {
        if (isOperationCancelled(error)) {
          operation.finishCancelled();
          if (removedConfig) await configStore.addProvider(previous).catch(() => undefined);
          return c.json(err('Operation cancelled', { operationId: operation.operationId, result: 'cancelled' }), 409);
        }
        const reason = safeErrorMessage(error);
        operation.fail('removing', reason);
        return c.json(err(reason), 500);
      }
      cancelChecks(synax, { provider: providerId });
      const status = await synax.markProviderRemoved(providerId);
      operation.succeed('removing', 'Provider removed');
      return c.json(ok({ message: 'Provider removed', status, operationId: operation.operationId }));
    });

    // Group API
    app.get('/api/groups', async (c) => {
      const cfg = await configStore.getConfig();
      return c.json(ok(redactSecrets(cfg.groups || [])));
    });
    app.post('/api/groups', async (c) => {
      const body = await c.req.json<GroupConfig>();
      if (!body.id) return c.json(err('id required'), 400);
      const operation = operations.create('group', body.id, 'group.add', 'starting');
      try {
        operation.throwIfCancelled();
        await configStore.addGroup(body);
        operation.throwIfCancelled();
        cancelChecks(synax, { group: body.id });
        synax.addGroup(body);
      } catch (error) {
        if (isOperationCancelled(error)) {
          operation.finishCancelled();
          await configStore.removeGroup(body.id).catch(() => false);
          return c.json(err('Operation cancelled', { operationId: operation.operationId, result: 'cancelled' }), 409);
        }
        const reason = safeErrorMessage(error);
        operation.fail('starting', reason);
        return c.json(err(reason), 500);
      }
      operation.succeed('starting', 'Group added');
      return c.json(ok({ message: 'Group added', operationId: operation.operationId }));
    });
    app.put('/api/groups/:id', async (c) => {
      const body = await c.req.json<GroupConfig>();
      if (body.id && body.id !== c.req.param('id')) return c.json(err('Group id cannot differ from path id'), 400);
      body.id = c.req.param('id');
      const operation = operations.create('group', c.req.param('id'), 'group.update', 'reconfiguring');
      const cfg = await configStore.getConfig();
      const previous = (cfg.groups ?? []).find((group) => group.id === c.req.param('id'));
      try {
        operation.throwIfCancelled();
        const updated = await configStore.updateGroup(c.req.param('id'), body);
        operation.throwIfCancelled();
        if (!updated) {
          operation.fail('reconfiguring', 'Group not found');
          return c.json(err('Group not found'), 404);
        }
        cancelChecks(synax, { group: body.id });
        synax.addGroup(body);
      } catch (error) {
        if (isOperationCancelled(error)) {
          operation.finishCancelled();
          if (previous) await configStore.updateGroup(c.req.param('id'), previous).catch(() => false);
          return c.json(err('Operation cancelled', { operationId: operation.operationId, result: 'cancelled' }), 409);
        }
        const reason = safeErrorMessage(error);
        operation.fail('reconfiguring', reason);
        return c.json(err(reason), 500);
      }
      operation.succeed('reconfiguring', 'Group updated');
      return c.json(ok({ message: 'Group updated', operationId: operation.operationId }));
    });
    app.delete('/api/groups/:id', async (c) => {
      const groupId = c.req.param('id');
      const operation = operations.create('group', groupId, 'group.remove', 'removing');
      const cfg = await configStore.getConfig();
      const previous = (cfg.groups ?? []).find((group) => group.id === groupId);
      let removedConfig = false;
      try {
        operation.throwIfCancelled();
        const removed = await configStore.removeGroup(groupId);
        if (!removed) {
          operation.fail('removing', 'Group not found');
          return c.json(err('Group not found'), 404);
        }
        removedConfig = true;
        operation.throwIfCancelled();
      } catch (error) {
        if (isOperationCancelled(error)) {
          operation.finishCancelled();
          if (removedConfig && previous) await configStore.addGroup(previous).catch(() => undefined);
          return c.json(err('Operation cancelled', { operationId: operation.operationId, result: 'cancelled' }), 409);
        }
        const reason = safeErrorMessage(error);
        operation.fail('removing', reason);
        return c.json(err(reason), 500);
      }
      cancelChecks(synax, { group: groupId });
      const status = synax.markGroupRemoved(groupId);
      operation.succeed('removing', 'Group removed');
      return c.json(ok({ message: 'Group removed', status, operationId: operation.operationId }));
    });

    // Endpoint API
    app.get('/api/endpoints', async (c) => {
      const cfg = await configStore.getConfig();
      return c.json(ok(redactSecrets(cfg.endpoints || [])));
    });
    app.post('/api/endpoints', (c) => {
      // Injected stores need not expose transactions; serialize this Host's check + add admission.
      const adding = endpointAddTail.then(async () => {
        const body = await c.req.json<EndpointConfig>();
        if (!body.use) return c.json(err('use required'), 400);
        try {
          parseSynaxContributionReference(body.use);
        } catch (error) {
          return c.json(err(safeErrorMessage(error)), 400);
        }
        if (!body.basePath) return c.json(err('basePath is required for a new endpoint route topology'), 400);
        try {
          body.basePath = normalizeBasePath(body.basePath);
        } catch (error) {
          return c.json(err(safeErrorMessage(error)), 400);
        }
        const existing = routeSlots.get(body.basePath);
        try {
          existing?.assertOwner(`endpoint:${body.use}`);
          assertEndpointPathAvailable(await configStore.getConfig(), body);
        } catch (error) {
          if (error instanceof PluginRouteConflictError) return c.json(err(error.message), 409);
          throw error;
        }
        const operation = operations.create('endpoint', body.use, 'endpoint.add', 'starting');
        try {
          operation.throwIfCancelled();
          await configStore.addEndpoint(body);
          operation.throwIfCancelled();
        } catch (error) {
          if (isOperationCancelled(error)) {
            operation.finishCancelled();
            await configStore.removeEndpoint(body.use).catch(() => false);
            return c.json(err('Operation cancelled', { operationId: operation.operationId, result: 'cancelled' }), 409);
          }
          const reason = safeErrorMessage(error);
          operation.fail('starting', reason);
          return c.json(err(reason), error instanceof PluginRouteConflictError ? 409 : 500);
        }
        const manager = await registry.snapshot(bootstrapContext);
        const pendingRestart = (existing ?? new SynaxRouteSlot(body.basePath, `endpoint:${body.use}`)).pendingRestart({
          desiredRevision: manager.desiredRevision,
          pendingConfigurationRevision: ++pendingConfigurationRevision,
          activeInstanceId: existing?.instanceId,
          effectiveConfigurationStatus: existing ? 'active_previous' : 'unavailable',
        });
        operation.succeed('starting', 'Endpoint added');
        return c.json(ok({ message: 'Endpoint added', operationId: operation.operationId, pendingRestart }));
      });
      endpointAddTail = adding.then(
        () => undefined,
        () => undefined,
      );
      return adding;
    });
    app.delete('/api/endpoints/:use', async (c) => {
      const endpointUse = c.req.param('use');
      const operation = operations.create('endpoint', endpointUse, 'endpoint.remove', 'removing');
      const cfg = await configStore.getConfig();
      const previous = (cfg.endpoints ?? []).find((endpoint) => endpoint.use === endpointUse);
      let removedConfig = false;
      try {
        operation.throwIfCancelled();
        const removed = await configStore.removeEndpoint(endpointUse);
        if (!removed) {
          operation.fail('removing', 'Endpoint not found');
          return c.json(err('Endpoint not found'), 404);
        }
        removedConfig = true;
        operation.throwIfCancelled();
      } catch (error) {
        if (isOperationCancelled(error)) {
          operation.finishCancelled();
          if (removedConfig && previous) await configStore.addEndpoint(previous).catch(() => undefined);
          return c.json(err('Operation cancelled', { operationId: operation.operationId, result: 'cancelled' }), 409);
        }
        const reason = safeErrorMessage(error);
        operation.fail('removing', reason);
        return c.json(err(reason), 500);
      }
      const slot = endpointSlotByReference.get(endpointUse);
      if (slot) {
        slot.tombstone();
        endpointSlotByReference.delete(endpointUse);
      }
      const handle = endpointHandles.get(endpointUse);
      endpointHandles.delete(endpointUse);
      let cleanup: { status: 'complete' } | { status: 'degraded'; retryable: true; error: string } = {
        status: 'complete',
      };
      if (handle) {
        try {
          await handle.close('Endpoint removed from configuration');
        } catch (error) {
          const message = safeErrorMessage(error);
          cleanup = { status: 'degraded', retryable: true, error: message };
          log.warn(`[server] endpoint cleanup degraded: ${endpointUse}: ${message}`);
        }
      }
      operation.succeed(
        'removing',
        cleanup.status === 'complete' ? 'Endpoint removed' : 'Endpoint removed; cleanup degraded',
      );
      return c.json(ok({ message: 'Endpoint removed', operationId: operation.operationId, cleanup }));
    });

    app.get('/api/models', (c) => c.json(ok(redactSecrets(synax.listModels()))));
    app.get('/api/model-catalog', (c) => {
      const group = c.req.query('group'),
        model = c.req.query('model');
      return c.json(
        ok(
          redactSecrets(
            synax
              .listModelCatalog()
              .filter(
                (m) => (group === undefined || m.groupId === group) && (model === undefined || m.modelId === model),
              ),
          ),
        ),
      );
    });
    app.get('/api/runtime/status', (c) =>
      c.json(
        ok({
          runtime: synax.getRuntimeStatus(),
          providers: synax.listProviderStatuses(),
          groups: synax.listGroupStatuses(),
          dispatchers: synax.listDispatcherStatuses(),
        }),
      ),
    );
    const observationScope = async (request: Request) => {
      const cfg = await configStore.getConfig();
      return {
        runtime: synax,
        store: telemetryStore,
        authorization: cfg.authorization,
        caller: resolveCallerIdentity(request, cfg),
      };
    };
    app.get('/api/diagnostics', async (c) => {
      c.header('cache-control', 'no-store');
      const query = diagnosticQuery.safeParse(c.req.query());
      if (!query.success) return c.json(err('Invalid diagnostic query'), 400);
      return c.json(ok(inspect(await observationScope(c.req.raw), query.data)));
    });
    app.post('/api/checks', async (c) => {
      c.header('cache-control', 'no-store');
      if (c.req.header('content-type')?.split(';')[0].trim() !== 'application/json')
        return c.json(err('Expected JSON'), 415);
      const input = checkInput.safeParse(await readBoundedJson(c.req.raw, 8192).catch(() => null));
      if (!input.success) return c.json(err('Invalid member check'), 400);
      return c.json(ok(await checkMember(await observationScope(c.req.raw), input.data, c.req.raw.signal)));
    });
    app.get('/api/costs', async (c) => {
      c.header('cache-control', 'no-store');
      const query = costQuery.safeParse(c.req.query());
      if (!query.success) return c.json(err('Invalid cost query'), 400);
      return c.json(ok(costs(await observationScope(c.req.raw), query.data)));
    });

    app.get('/api/telemetry/events', (c) => c.json(ok(telemetryStore.query(parseTelemetryQuery(c.req.url)))));
    app.get('/api/telemetry/requests/:requestId', (c) =>
      c.json(ok(telemetryStore.getRequest(c.req.param('requestId')))),
    );
    app.get('/api/operations', (c) => {
      const query = parseTelemetryQuery(c.req.url);
      const operationQuery = parseOperationQuery(c.req.url);
      const result = telemetryStore.query(
        query,
        (event) =>
          (event.type === 'operation' || event.type === 'operation:log') &&
          matchesOperationQuery(event, operationQuery),
      );
      return c.json(
        ok({
          events: result.events,
          nextCursor: result.nextCursor,
          coverage: result.coverage,
        }),
      );
    });
    app.post('/api/operations/:operationId/cancel', (c) => {
      const operationId = c.req.param('operationId');
      const result = operations.cancel(operationId);
      if (result.status === 'accepted') {
        return c.json(ok({ operationId, result: 'accepted' }));
      }
      if (result.status === 'terminal') {
        return c.json(ok({ operationId, result: result.result }));
      }
      const message = 'Operation not found';
      const operation = {
        entityKind: 'runtime' as const,
        entityId: 'operations',
        step: 'operation.cancel',
        phase: 'cancelled' as const,
        result: 'failure' as const,
        cancelSupported: true,
      };
      telemetryStore.append({
        type: 'operation',
        operationId,
        timestamp: Date.now(),
        status: 'failure',
        errorMessage: message,
        operation,
      });
      telemetryStore.append({
        type: 'operation:log',
        operationId,
        timestamp: Date.now(),
        log: { level: 'warn', message },
        operation,
      });
      return c.json(err(message, { operationId, result: 'not_found' }), 404);
    });
    app.get('/api/analytics/summary', (c) => {
      const window = parseAnalyticsWindow(c.req.url);
      const result = telemetryStore.query({ since: window.from, limit: telemetryStore.getMaxEvents() });
      return c.json(ok(summarizeAnalytics(result.events, result.coverage, window)));
    });
    app.get('/api/analytics/series', (c) => {
      const window = parseAnalyticsWindow(c.req.url);
      const result = telemetryStore.query({ since: window.from, limit: telemetryStore.getMaxEvents() });
      try {
        return c.json(ok(buildAnalyticsSeries(result.events, result.coverage, window)));
      } catch (error) {
        if (error instanceof RangeError) return c.json(err(error.message), 400);
        throw error;
      }
    });

    const endpointContext = (reference: string): EndpointContext => ({
      logger: synax.logger.scope(`endpoint-${reference}`),
      language: synax.language,
      models: () => synax.listModels(),
      caller: (request) => resolveCallerIdentity(request, config),
    });

    const publishEndpoint = async (ec: EndpointConfig, index: number): Promise<void> => {
      const instanceId = contributionInstanceId('endpoint', ec, index);
      const handle = await synax.createEndpoint(
        ec.use,
        instanceId,
        (ec.options ?? {}) as import('@nerax-ai/plugin').JsonObject,
        {
          timeoutMs: getStartupTimeoutMs(config, 'endpointLoad'),
        },
      );
      try {
        const endpoint = handle.value;
        const basePath = normalizeBasePath(ec.basePath ?? endpoint.basePath);
        const owner = `endpoint:${ec.use}`;
        const slot = routeSlots.get(basePath) ?? new SynaxRouteSlot(basePath, owner);
        slot.assertOwner(owner);
        if (!routeSlots.has(basePath)) {
          routeSlots.set(basePath, slot);
        }
        const sub = new Hono();
        endpoint.registerRoutes(sub, endpointContext(ec.use));
        slot.publish(owner, {
          generation: handle.generation,
          instanceId,
          fetch: (request, env) => sub.fetch(rebasePluginRequest(request, slot.basePath), env),
        });
        endpointSlotByReference.set(ec.use, slot);
        endpointHandles.set(ec.use, handle);
        handle.signal.addEventListener(
          'abort',
          () => {
            if (endpointHandles.get(ec.use) === handle) {
              slot.tombstone(handle.generation);
              endpointHandles.delete(ec.use);
            }
          },
          { once: true },
        );
      } catch (error) {
        await handle.close(error).catch((cleanupError) => {
          log.warn(`[server] endpoint candidate cleanup degraded: ${ec.use}: ${safeErrorMessage(cleanupError)}`);
        });
        throw error;
      }
    };

    const publishApi = async (ac: EndpointConfig, index: number): Promise<void> => {
      const instanceId = contributionInstanceId('api', ac, index);
      const handle = await synax.createApi(
        ac.use,
        instanceId,
        (ac.options ?? {}) as import('@nerax-ai/plugin').JsonObject,
        {
          timeoutMs: getStartupTimeoutMs(config, 'apiLoad'),
        },
      );
      try {
        const plugin = handle.value;
        const basePath = normalizeBasePath(`/api${normalizeBasePath(ac.basePath ?? plugin.basePath)}`);
        const owner = `api:${ac.use}`;
        const slot = routeSlots.get(basePath) ?? new SynaxRouteSlot(basePath, owner);
        slot.assertOwner(owner);
        if (!routeSlots.has(basePath)) {
          routeSlots.set(basePath, slot);
        }
        const sub = new Hono();
        plugin.registerRoutes(sub, { models: () => synax.listModels() });
        slot.publish(owner, {
          generation: handle.generation,
          instanceId,
          fetch: (request, env) => sub.fetch(rebasePluginRequest(request, slot.basePath), env),
        });
        apiSlotByReference.set(ac.use, slot);
        apiHandles.set(ac.use, handle);
        handle.signal.addEventListener(
          'abort',
          () => {
            if (apiHandles.get(ac.use) === handle) {
              slot.tombstone(handle.generation);
              apiHandles.delete(ac.use);
            }
          },
          { once: true },
        );
      } catch (error) {
        await handle.close(error).catch((cleanupError) => {
          log.warn(`[server] API candidate cleanup degraded: ${ac.use}: ${safeErrorMessage(cleanupError)}`);
        });
        throw error;
      }
    };

    // Mount one stable route slot for every configured endpoint topology.
    for (const [index, ec] of (config.endpoints ?? []).entries()) {
      try {
        parseSynaxContributionReference(ec.use);
        await publishEndpoint(ec, index);
      } catch (error) {
        log.warn(`[server] endpoint failed to load: ${ec.use}: ${safeErrorMessage(error)}`);
        if (ec.basePath) {
          const basePath = normalizeBasePath(ec.basePath);
          if (!routeSlots.has(basePath)) {
            const slot = new SynaxRouteSlot(basePath, `endpoint:${ec.use}`);
            routeSlots.set(basePath, slot);
            endpointSlotByReference.set(ec.use, slot);
          }
        }
      }
    }

    // Mount api plugins under /api
    for (const [index, ac] of (config.api ?? []).entries()) {
      try {
        parseSynaxContributionReference(ac.use);
        await publishApi(ac, index);
      } catch (error) {
        log.warn(`[server] api plugin failed to load: ${ac.use}: ${safeErrorMessage(error)}`);
        if (ac.basePath) {
          const basePath = normalizeBasePath(`/api${normalizeBasePath(ac.basePath)}`);
          if (!routeSlots.has(basePath)) {
            const slot = new SynaxRouteSlot(basePath, `api:${ac.use}`);
            routeSlots.set(basePath, slot);
            apiSlotByReference.set(ac.use, slot);
          }
        }
      }
    }

    // Hono matches in registration order: specific stable topologies must precede parent/root wildcards.
    // Later configuration additions still require a restart; only targets in these slots are replaced live.
    for (const slot of [...routeSlots.values()].sort((a, b) => b.basePath.length - a.basePath.length)) {
      mountSynaxRouteSlot(app, slot);
    }

    const managerSnapshot = await registry.snapshot(bootstrapContext);
    const managerEvents = await registry.subscribe({
      afterCursor: managerSnapshot.watermark,
      context: bootstrapContext,
    });
    startupEvents = managerEvents;
    let reconciliationClosed = false;
    const reconcileConfiguredContributions = async (affected: ReadonlySet<string> | undefined): Promise<void> => {
      const latest = await registry.snapshot(bootstrapContext);
      const liveConfig = await configStore.getConfig();
      const includes = (pluginId: string) => affected === undefined || affected.has(pluginId);
      for (const provider of liveConfig.providers ?? []) {
        const pluginId = pluginIdOf(provider.use);
        if (!includes(pluginId)) continue;
        const generation = latest.plugins[pluginId]?.generation;
        if (latest.plugins[pluginId]?.state !== 'active') continue;
        if (synax.getHostedContributionGeneration('provider', provider.id) === generation) continue;
        cancelChecks(synax, { provider: provider.id });
        await synax.updateProvider(provider).catch((error) => {
          synax.markProviderFailed(provider.id, safeErrorMessage(error));
        });
      }
      for (const [index, endpoint] of (liveConfig.endpoints ?? []).entries()) {
        const pluginId = pluginIdOf(endpoint.use);
        if (!includes(pluginId) || latest.plugins[pluginId]?.state !== 'active') continue;
        if (endpointSlotByReference.get(endpoint.use)?.generation === latest.plugins[pluginId]?.generation) continue;
        await publishEndpoint(endpoint, index).catch((error) =>
          log.warn(`[server] endpoint rebuild failed: ${safeErrorMessage(error)}`),
        );
      }
      for (const [index, api] of (liveConfig.api ?? []).entries()) {
        const pluginId = pluginIdOf(api.use);
        if (!includes(pluginId) || latest.plugins[pluginId]?.state !== 'active') continue;
        if (apiSlotByReference.get(api.use)?.generation === latest.plugins[pluginId]?.generation) continue;
        await publishApi(api, index).catch((error) =>
          log.warn(`[server] api rebuild failed: ${safeErrorMessage(error)}`),
        );
      }
    };
    const reconciliation = (async () => {
      try {
        for await (const delivery of managerEvents) {
          if (reconciliationClosed) break;
          await reconcileConfiguredContributions(
            delivery.type === 'gap' ? undefined : new Set(delivery.value.affectedPluginIds),
          );
        }
      } catch (error) {
        if (!reconciliationClosed)
          log.warn(`[server] plugin contribution reconciliation stopped: ${safeErrorMessage(error)}`);
      }
    })();

    let closed = false;
    return {
      app,
      synax,
      telemetryStore,
      operations,
      pluginAdminService: adminService,
      close: async () => {
        if (closed) return;
        closed = true;
        cancelChecks(synax);
        reconciliationClosed = true;
        const results = await Promise.allSettled([
          managerEvents.return(),
          ...[...routeSlots.values()].map(async (slot) => slot.tombstone()),
          synax.close(),
          ...(registryOwnership === 'owned' ? [registry.close()] : []),
        ]);
        await reconciliation.catch(() => undefined);
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failures.length > 0)
          throw new AggregateError(
            failures.map((failure) => failure.reason),
            'Synax Server close failed',
          );
      },
    };
  } catch (error) {
    const cleanup = await Promise.allSettled([
      ...(startupEvents ? [startupEvents.return()] : []),
      ...(startupSynax ? [startupSynax.close()] : []),
      ...(registryOwnership === 'owned' ? [registry.close()] : []),
    ]);
    const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length > 0) {
      log.warn(
        `[server] startup cleanup degraded: ${failures.map((failure) => safeErrorMessage(failure.reason)).join('; ')}`,
      );
    }
    throw error;
  }
}

function contributionInstanceId(type: 'endpoint' | 'api', config: EndpointConfig, index: number): string {
  return `${type}:${index}:${config.use}`;
}

function pluginIdOf(reference: string): string {
  return parseSynaxContributionReference(reference).pluginId;
}

function rebasePluginRequest(request: Request, basePath: string): Request {
  const url = new URL(request.url);
  const suffix = basePath === '/' ? url.pathname : url.pathname.slice(basePath.length);
  url.pathname = suffix.startsWith('/') && suffix.length > 0 ? suffix : '/';
  return new Request(url, request);
}
