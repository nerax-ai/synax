import { readFile } from 'fs/promises';
import { Command } from 'commander';
import type { PluginAdminAction, PluginAdminLock } from '@synax-ai/sdk';
import { inspectSynaxPluginSource } from '@synax-ai/core';
import { pluginAdminClient, type ServerApiOptions } from '../server-api.js';

interface PluginOptions extends ServerApiOptions {
  expectedRevision?: string;
  disabled?: boolean;
  offline?: boolean;
}

export function registerPluginCommands(program: Command): void {
  const plugin = program.command('plugin').description('Manage the Host-owned plugin control plane');

  plugin
    .command('list')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token')
    .action(async (options: PluginOptions) => print(await execute(options, { type: 'catalog.list' })));

  plugin
    .command('snapshot')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token')
    .action(async (options: PluginOptions) => print(await execute(options, { type: 'snapshot.get' })));

  plugin
    .command('inspect <source>')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token')
    .option('--offline', 'Use the lease-free supply inspector')
    .action(async (source: string, options: PluginOptions) => {
      if (options.offline) return print(await inspectSynaxPluginSource(source));
      print(await execute(options, { type: 'source.inspect', source }));
    });

  plugin
    .command('install <source>')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token')
    .option('--disabled', 'Install without enabling')
    .option('--expected-revision <revision>', 'Optimistic desired revision')
    .action(async (source: string, options: PluginOptions) =>
      print(
        await execute(options, {
          type: 'plugin.install',
          source,
          enabled: !options.disabled,
          expectedRevision: revision(options.expectedRevision),
        }),
      ),
    );

  for (const action of ['enable', 'disable', 'refresh', 'retry', 'uninstall'] as const) {
    plugin
      .command(`${action} <plugin-id>`)
      .option('--server <url>', 'Server URL')
      .option('--auth-token <token>', 'Bearer token')
      .option('--expected-revision <revision>', 'Optimistic desired revision')
      .action(async (pluginId: string, options: PluginOptions) =>
        print(
          await execute(options, {
            type: `plugin.${action}` as PluginAdminAction['type'],
            pluginId,
            expectedRevision: revision(options.expectedRevision),
          } as PluginAdminAction),
        ),
      );
  }

  plugin
    .command('lock-export')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token')
    .action(async (options: PluginOptions) => print(await execute(options, { type: 'lock.export' })));

  plugin
    .command('lock-apply <file>')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token')
    .option('--expected-revision <revision>', 'Optimistic desired revision')
    .action(async (file: string, options: PluginOptions) => {
      const lock = JSON.parse(await readFile(file, 'utf8')) as PluginAdminLock;
      print(
        await execute(options, {
          type: 'lock.apply',
          lock,
          expectedRevision: revision(options.expectedRevision),
        }),
      );
    });
}

async function execute(options: ServerApiOptions, action: PluginAdminAction) {
  const result = await pluginAdminClient(options).execute(action);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
}

function revision(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error('expected revision must be a non-negative integer');
  return parsed;
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}
