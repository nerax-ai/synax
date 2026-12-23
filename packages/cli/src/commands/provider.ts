import { Command } from 'commander';
import inquirer from 'inquirer';
import type { ProviderConfig } from '@synax-ai/sdk';
import { getConfigStore } from '../utils.js';
import { inspectPluginContributions, promptSchema } from '../schema-utils.js';
import { fetchServerApi, pluginAdminClient, type ServerApiOptions } from '../server-api.js';

interface ProviderCommandOptions extends ServerApiOptions {
  offline?: boolean;
}

export function registerProviderCommands(program: Command) {
  const provider = program.command('provider').description('Manage providers');

  provider
    .command('list')
    .description('List all providers')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token for remote management APIs')
    .option('--offline', 'Read the local configuration without contacting a running Host')
    .action(async (opts: ProviderCommandOptions) => {
      if (!opts.offline) return printProviders(await fetchServerApi(opts, '/api/providers'));
      const store = getConfigStore();
      const config = await store.getConfig();
      printProviders(config.providers ?? []);
    });

  provider
    .command('add')
    .description('Add a provider')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token for remote management APIs')
    .option('--offline', 'Inspect plugin sources and edit local configuration without a running Host')
    .action(async (opts: ProviderCommandOptions) => {
      const store = getConfigStore();
      const config = await store.getConfig();
      const providers = opts.offline
        ? await inspectPluginContributions(config.plugins ?? [], 'provider')
        : await onlineDescriptors(opts, 'provider');
      if (!providers.length) {
        console.log('No provider plugins found');
        return;
      }

      const basic = await inquirer.prompt([
        {
          type: 'input',
          name: 'id',
          message: 'Provider ID:',
          validate: (v) => (v && !config.providers?.find((p) => p.id === v)) || 'ID required or exists',
        },
        {
          type: 'list',
          name: 'use',
          message: 'Provider plugin:',
          choices: providers.map((entry) => ({ name: entry.displayName ?? entry.canonicalId, value: entry.canonicalId })),
        },
        { type: 'input', name: 'proxy', message: 'Proxy URL (optional):' },
      ]);

      // Get schema and prompt for options
      const descriptor = providers.find((entry) => entry.canonicalId === basic.use);
      const options = descriptor?.schema ? await promptSchema(descriptor.schema) : {};

      if (opts.offline) await store.addProvider({ ...basic, options });
      else
        await fetchServerApi(opts, '/api/providers', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...basic, options }),
        });
      console.log(`Provider ${basic.id} added`);
    });

  provider
    .command('remove <id>')
    .description('Remove a provider')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token for remote management APIs')
    .option('--offline', 'Edit local configuration without contacting a running Host')
    .action(async (id: string, opts: ProviderCommandOptions) => {
      if (!opts.offline) {
        const result = await fetchServerApi(opts, `/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        console.log(result.message ?? `Provider ${id} removed`);
        return;
      }
      const store = getConfigStore();
      const removed = await store.removeProvider(id);
      console.log(
        removed
          ? `Provider ${id} removed (offline config only; running server state is not updated)`
          : 'Provider not found',
      );
    });
}

async function onlineDescriptors(options: ServerApiOptions, type: 'provider') {
  const result = await pluginAdminClient(options).execute({ type: 'descriptor.list', contributionType: type });
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data as import('@synax-ai/sdk').PluginAdminDescriptor[];
}

function printProviders(providers: ProviderConfig[]): void {
  console.log('Providers:');
  if (!providers.length) {
    console.log('  (none)');
    return;
  }
  providers.forEach((p) => console.log(`  - ${p.id}: ${p.use}`));
}
