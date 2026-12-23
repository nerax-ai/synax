#!/usr/bin/env node
import { pathToFileURL } from 'url';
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
    return { longRunning, close: longRunningHandle?.close };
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

const isDirectEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectEntry) {
  void runCli().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
