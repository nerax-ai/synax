import {
  decodePluginAdminAction,
  normalizePluginAdminError,
  pluginAdminResultAction,
  type PluginAdminAction,
  type PluginAdminContext,
  type PluginAdminResultAction,
  type PluginAdminService,
} from '@synax-ai/sdk';
import type { Hono } from 'hono';
import { resolvePluginAdminContext } from './security';
import type { ConfigStore, ServerConfig } from './types';

export function mountPluginAdminHttp(
  app: Hono<any>,
  options: { service: PluginAdminService; configStore: ConfigStore },
): void {
  app.post('/api/plugins/actions', async (c) => {
    let input: unknown;
    try {
      const context = await trustedContext(c, options.configStore);
      input = await c.req.json<unknown>();
      const action = decodePluginAdminAction(input);
      const result = await options.service.execute(action, context);
      return c.json(result, result.ok ? 200 : statusFor(result.error.code));
    } catch (error) {
      return errorResponse(c, pluginAdminResultAction(input), error);
    }
  });

  app.get('/api/plugins/snapshot', async (c) => executeRead(c, options, { type: 'snapshot.get' }));
  app.get('/api/plugins/catalog', async (c) => executeRead(c, options, { type: 'catalog.list' }));
  app.get('/api/plugins/descriptors', async (c) =>
    executeRead(c, options, {
      type: 'descriptor.list',
      contributionType: c.req.query('type') || undefined,
    }),
  );
  app.get('/api/plugins/lock', async (c) => executeRead(c, options, { type: 'lock.export' }));

  app.get('/api/plugins/events', async (c) => {
    try {
      const context = await trustedContext(c, options.configStore);
      const afterCursor = optionalInteger(c.req.query('afterCursor'), 'afterCursor', 0);
      const capacity = optionalInteger(c.req.query('capacity'), 'capacity', 1);
      const subscription = await options.service.subscribe({ afterCursor, capacity }, context);
      const encoder = new TextEncoder();
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        c.req.raw.signal.removeEventListener('abort', abort);
        await subscription.return().catch(() => undefined);
      };
      const abort = () => void close();
      c.req.raw.signal.addEventListener('abort', abort, { once: true });
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (closed) return;
          try {
            const delivery = await subscription.next();
            if (delivery.done) {
              await close();
              controller.close();
              return;
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(delivery.value)}\n\n`));
          } catch (error) {
            await close();
            controller.error(error);
          }
        },
        async cancel() {
          await close();
        },
      }, { highWaterMark: 0 });
      return new Response(stream, {
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    } catch (error) {
      return errorResponse(c, 'subscription.open', error);
    }
  });
  // Reserve the whole administration namespace: unknown paths/methods must not fall through to plugins.
  app.all('/api/plugins', (c) =>
    c.json(
      {
        ok: false,
        action: 'unknown',
        error: { code: 'not_found', message: 'Plugin administration route not found', retryable: false },
      },
      404,
    ),
  );
  app.all('/api/plugins/*', (c) =>
    c.json(
      {
        ok: false,
        action: 'unknown',
        error: { code: 'not_found', message: 'Plugin administration route not found', retryable: false },
      },
      404,
    ),
  );
}

async function executeRead(
  c: any,
  options: { service: PluginAdminService; configStore: ConfigStore },
  action: PluginAdminAction,
) {
  try {
    const decoded = decodePluginAdminAction(action);
    const result = await options.service.execute(decoded, await trustedContext(c, options.configStore));
    return c.json(result, result.ok ? 200 : statusFor(result.error.code));
  } catch (error) {
    return errorResponse(c, action.type, error);
  }
}

async function trustedContext(c: any, configStore: ConfigStore): Promise<PluginAdminContext> {
  return resolvePluginAdminContext(c, await configStore.getConfig());
}

function statusFor(code: string): 400 | 403 | 404 | 409 | 429 | 500 | 504 {
  if (code === 'forbidden' || code === 'transport_security') return 403;
  if (code === 'not_found') return 404;
  if (code === 'revision_conflict') return 409;
  if (code === 'subscription_limit') return 429;
  if (code === 'observation_timeout') return 504;
  if (code === 'invalid_request') return 400;
  return 500;
}

function optionalInteger(value: string | undefined, label: string, minimum: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw Object.assign(new Error(`${label} must be an integer >= ${minimum}`), { code: 'invalid_request' });
  }
  return parsed;
}

function errorResponse(c: any, action: PluginAdminResultAction, error: unknown) {
  const normalized = normalizePluginAdminError(error);
  return c.json({ ok: false as const, action, error: normalized }, statusFor(normalized.code));
}
