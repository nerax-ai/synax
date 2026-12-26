import { getLogger } from '@nerax-ai/logger';
import { Command } from 'commander';

export interface StartCommandContext {
  markLongRunning?: (handle?: AsyncCloseHandle) => void;
  startServer?: () => Promise<void | AsyncCloseHandle>;
}

export interface AsyncCloseHandle {
  close(): Promise<void>;
}

export function registerStartCommand(program: Command, context: StartCommandContext = {}) {
  program
    .command('start')
    .description('Start the Synax server')
    .option('-p, --port <port>', 'Port to listen on', '3000')
    .action(async (opts: { port: string }) => {
      process.env.PORT = opts.port;
      const handle = await (context.startServer ?? startServer)();
      context.markLongRunning?.(handle || undefined);
    });
}

async function startServer(): Promise<AsyncCloseHandle> {
  if (typeof Bun === 'undefined') throw new Error('Synax start requires Bun 1.3.14 or newer');
  const { createServer, FileConfigStore } = await import('@synax-ai/server');
  const log = getLogger('synax');
  const configStore = FileConfigStore.forApp('synax');
  const rawPort = process.env.PORT ?? '3000';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port > 65535) throw new Error('Invalid Synax port');
  const hostname = process.env.HOST ?? '127.0.0.1';
  const host = await createServer({ configStore, logger: log });
  let server: Bun.Server<undefined> | undefined;
  const close = async () => {
    try {
      await server?.stop(true);
    } finally {
      await host.close();
    }
  };
  try {
    server = Bun.serve({
      hostname,
      port,
      fetch: (request, bunServer) => host.app.fetch(request, { remoteAddress: bunServer.requestIP(request)?.address }),
      idleTimeout: 60,
    });
    log.info(`Synax server running on ${server.url.origin}`);
    log.info(`Config: ${configStore.path}`);
    return { close };
  } catch (error) {
    // The host already owns the registry writer lease even if the port is busy.
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Synax startup and cleanup failed', { cause: error });
    }
    throw error;
  }
}
