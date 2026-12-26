import { Command } from 'commander';
import {
  createLoggerRuntime,
  getGlobalLoggerRuntime,
  resetGlobalLoggerRuntime,
  setGlobalLoggerRuntime,
  type LoggerRuntime,
} from '@nerax-ai/logger';
import { registerStartCommand, type AsyncCloseHandle, type StartCommandContext } from './commands/start.js';
import { registerProviderCommands } from './commands/provider.js';
import { registerGroupCommands } from './commands/group.js';
import { registerEndpointCommands } from './commands/endpoint.js';
import { registerRuntimeCommands } from './commands/status.js';
import { registerPluginCommands } from './commands/plugin.js';
import { CLI_VERSION } from './version.js';

export interface CliRunResult {
  longRunning: boolean;
  close?: AsyncCloseHandle['close'];
}

export function createSynaxLoggerRuntime(): LoggerRuntime {
  return createLoggerRuntime({
    appName: 'synax',
    console: false,
    files: [{ filename: 'synax-%DATE%.log', level: 'debug' }],
  });
}

export function createCliProgram(context: StartCommandContext = {}): Command {
  const program = new Command();
  program.name('synax').description('Synax AI CLI').version(CLI_VERSION);

  registerStartCommand(program, context);
  registerProviderCommands(program);
  registerGroupCommands(program);
  registerEndpointCommands(program);
  registerRuntimeCommands(program);
  registerPluginCommands(program);

  return program;
}

export async function runCli(
  argv = process.argv,
  runtime: LoggerRuntime = createSynaxLoggerRuntime(),
  createProgram: (context: StartCommandContext) => Command = createCliProgram,
): Promise<CliRunResult> {
  let longRunning = false;
  let longRunningHandle: AsyncCloseHandle | undefined;
  const context: StartCommandContext = {
    markLongRunning(handle) {
      longRunning = true;
      longRunningHandle = handle;
    },
  };
  const cliProgram = createProgram(context);
  const previousRuntime = getGlobalLoggerRuntime();
  const shouldCloseRuntime = previousRuntime !== runtime;

  const closeOwnedRuntime = async () => {
    try {
      if (shouldCloseRuntime) await runtime.close();
    } finally {
      if (previousRuntime !== runtime && getGlobalLoggerRuntime() === runtime) await resetGlobalLoggerRuntime();
    }
  };

  try {
    setGlobalLoggerRuntime(runtime);
    await cliProgram.parseAsync(argv);
    if (!longRunning) {
      await closeOwnedRuntime();
    }
    if (!longRunningHandle) return { longRunning };
    const handle = longRunningHandle;
    let closing: Promise<void> | undefined;
    const close = () => {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      return (closing ??= Promise.resolve().then(() => handle.close()).finally(closeOwnedRuntime));
    };
    function onSignal() {
      void close().catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
    }
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    return { longRunning, close };
  } catch (error) {
    try {
      runtime.getLogger('synax').error('Synax CLI failed:', error);
    } catch {}
    try {
      await closeOwnedRuntime();
    } catch {}
    throw error;
  }
}
