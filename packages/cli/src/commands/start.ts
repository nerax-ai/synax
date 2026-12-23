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
  const [{ createServer, FileConfigStore }, { createLogger }] = await Promise.all([
    import('@synax-ai/server'),
    import('@nerax-ai/logger'),
  ]);
  const log = createLogger({
    appName: 'synax',
    console: false,
    files: [{ filename: 'synax-%DATE%.log', level: 'debug' }],
  });
  const configStore = FileConfigStore.forApp('synax');
  const port = parseInt(process.env.PORT || '3000', 10);
  const hostname = process.env.HOST ?? '127.0.0.1';
  try {
    const host = await createServer({ configStore, logger: log });
    const server = Bun.serve({
      hostname,
      port,
      fetch: (request, bunServer) => host.app.fetch(request, { remoteAddress: bunServer.requestIP(request)?.address }),
      idleTimeout: 60,
    });
    log.info(`Synax server running on http://${hostname}:${port}`);
    log.info(`Config: ${configStore.path}`);
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      server.stop(true);
      const results = await Promise.allSettled([host.close(), log.close()]);
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failures.length) throw new AggregateError(failures.map((failure) => failure.reason), 'Synax shutdown failed');
    };
    const onSignal = () => {
      void close().catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    return { close };
  } catch (error) {
    log.error('Failed to start server:', error);
    void log.close();
    throw error;
  }
}
