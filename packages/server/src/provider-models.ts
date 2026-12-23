import { createHash } from 'node:crypto';
import { redactSecrets, type ProviderConfig } from '@synax-ai/sdk';
import type { Synax } from '@synax-ai/core';
import type { Hono } from 'hono';
import type { SynaxServerBindings } from './server';
import type { ConfigStore } from './types';
import type { OperationRegistry } from './operations';
import { cancelChecks } from './checks';
import { readBoundedJson } from './managed-http';
import { ok, err } from './http';
import { modelChange, modelList, removesReference } from './model-config';

export const modelPaths = {
  models: '/api/providers/:id/models',
  discover: '/api/providers/:id/discover-models',
} as const;
function snapshot(p: ProviderConfig, model?: string) {
  const rows = p.models ?? [];
  const revision = createHash('sha256')
    .update(JSON.stringify([p.id, p.use, p.options?.baseURL, rows, model]))
    .digest('hex');
  return { revision, models: model === undefined ? rows : rows.filter((m) => m.id === model) };
}
export function mountProviderModels(
  app: Hono<{ Bindings: SynaxServerBindings }>,
  store: ConfigStore,
  runtime: Synax,
  operations: OperationRegistry,
) {
  // A revision check and the corresponding model write must not interleave with
  // another provider replacement or a group binding in this server.
  let writes = 0,
    editing = false;
  app.use('/api/*', async (c, next) => {
    if (
      !['POST', 'PUT', 'DELETE'].includes(c.req.method) ||
      !/^\/api\/(providers|groups)(\/|$)/.test(c.req.path) ||
      (c.req.method === 'POST' && c.req.path.endsWith('/discover-models'))
    )
      return next();
    const catalog = c.req.method === 'PUT' && /^\/api\/providers\/[^/]+\/models$/.test(c.req.path);
    if (editing || (catalog && writes)) return c.json(err('configuration_busy'), 409);
    writes++;
    if (catalog) editing = true;
    try {
      await next();
    } finally {
      writes--;
      if (catalog) editing = false;
    }
  });
  app.get(modelPaths.models, async (c) => {
    const p = (await store.getConfig()).providers?.find((p) => p.id === c.req.param('id'));
    if (!p) return c.json(err('unknown_provider'), 404);
    c.header('Cache-Control', 'no-store');
    return c.json(ok(redactSecrets(snapshot(p, c.req.query('model')))));
  });
  app.post(modelPaths.discover, async (c) => {
    const p = runtime.getProvider(c.req.param('id'));
    const lang = p?.language;
    if (!lang?.models) return c.json(err('discovery_unavailable'), 422);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(12000)]);
    try {
      const aborted = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(Error('timeout')), { once: true });
      });
      signal.throwIfAborted();
      const models = modelList.parse(await Promise.race([lang.models(signal), aborted]));
      if (runtime.getProvider(c.req.param('id')) !== p) return c.json(err('provider_changed'), 409);
      c.header('Cache-Control', 'no-store');
      return c.json(ok(redactSecrets(models)));
    } catch {
      return c.json(err('discovery_failed'), 502);
    }
  });
  app.put(modelPaths.models, async (c) => {
    const parsed = modelChange.safeParse(await readBoundedJson(c.req.raw, 1_000_000).catch(() => null));
    if (!parsed.success) return c.json(err('invalid_models'), 400);
    const { models, revision } = parsed.data;
    const cfg = await store.getConfig();
    const p = cfg.providers?.find((p) => p.id === c.req.param('id'));
    if (!p) return c.json(err('unknown_provider'), 404);
    if (snapshot(p).revision !== revision) return c.json(err('models_changed'), 409);
    if (removesReference(p.id, p.models ?? [], models, cfg.groups ?? [])) return c.json(err('model_in_use'), 409);
    const updated = { ...p, models };
    const op = operations.create('provider', p.id, 'provider.models', 'reconfiguring');
    try {
      op.throwIfCancelled();
      if (!(await store.updateProvider(p.id, updated))) throw Error('provider_not_saved');
      if (op.cancelled) {
        await store.updateProvider(p.id, p);
        op.finishCancelled();
        return c.json(err('cancelled'), 409);
      }
      cancelChecks(runtime, { provider: p.id });
      runtime.setProviderModels(p.id, models);
      op.succeed('reconfiguring', 'Provider models updated');
      return c.json(ok(redactSecrets(snapshot(updated))));
    } catch {
      op.fail('reconfiguring', 'Model configuration was not saved');
      return c.json(err('model_write_failed'), 500);
    }
  });
}
