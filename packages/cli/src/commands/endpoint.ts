import { Command } from 'commander';
import inquirer from 'inquirer';
import type { EndpointConfig } from '@synax-ai/server';
import { getConfigStore } from '../utils.js';
import { inspectPluginContributions, promptSchema } from '../schema-utils.js';
import { fetchServerApi, pluginAdminClient, type ServerApiOptions } from '../server-api.js';

interface EndpointCommandOptions extends ServerApiOptions {
  offline?: boolean;
}

export function registerEndpointCommands(program: Command) {
  const endpoint = program.command('endpoint').description('Manage endpoints');

  endpoint
    .command('list')
    .description('List all endpoints')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token for remote management APIs')
    .option('--offline', 'Read local configuration without contacting a running Host')
    .action(async (opts: EndpointCommandOptions) => {
      if (!opts.offline) return printEndpoints(await fetchServerApi(opts, '/api/endpoints'));
      const store = getConfigStore();
      const config = await store.getConfig();
      printEndpoints(config.endpoints ?? []);
    });

  endpoint
    .command('add')
    .description('Add an endpoint')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token for remote management APIs')
    .option('--offline', 'Inspect plugin sources and edit local configuration without a running Host')
    .action(async (opts: EndpointCommandOptions) => {
      const store = getConfigStore();
      const config = await store.getConfig();
      const endpoints = opts.offline
        ? await inspectPluginContributions(config.plugins ?? [], 'endpoint')
        : await onlineDescriptors(opts, 'endpoint');
      if (!endpoints.length) {
        console.log('No endpoint plugins found');
        return;
      }

      const basic = await inquirer.prompt([
        {
          type: 'list',
          name: 'use',
          message: 'Endpoint plugin:',
          choices: endpoints.map((entry) => ({ name: entry.displayName ?? entry.canonicalId, value: entry.canonicalId })),
        },
        { type: 'input', name: 'basePath', message: 'Base path:' },
      ]);

      const descriptor = endpoints.find((entry) => entry.canonicalId === basic.use);
      const options = descriptor?.schema ? await promptSchema(descriptor.schema) : {};

      if (opts.offline) await store.addEndpoint({ ...basic, options });
      else
        await fetchServerApi(opts, '/api/endpoints', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...basic, options }),
        });
      console.log(`Endpoint ${basic.use} added`);
    });

  endpoint
    .command('remove <use>')
    .description('Remove an endpoint')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token for remote management APIs')
    .option('--offline', 'Edit local configuration without contacting a running Host')
    .action(async (use: string, opts: EndpointCommandOptions) => {
      if (!opts.offline) {
        const result = await fetchServerApi(opts, `/api/endpoints/${encodeURIComponent(use)}`, { method: 'DELETE' });
        console.log(result.message ?? `Endpoint ${use} removed`);
        return;
      }
      const store = getConfigStore();
      const removed = await store.removeEndpoint(use);
      console.log(
        removed
          ? `Endpoint ${use} removed (offline config only; running server state is not updated)`
          : 'Endpoint not found',
      );
    });
}

async function onlineDescriptors(options: ServerApiOptions, type: 'endpoint') {
  const result = await pluginAdminClient(options).execute({ type: 'descriptor.list', contributionType: type });
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data as import('@synax-ai/sdk').PluginAdminDescriptor[];
}

function printEndpoints(endpoints: EndpointConfig[]): void {
  console.log('Endpoints:');
  if (!endpoints.length) {
    console.log('  (none)');
    return;
  }
  endpoints.forEach((e) => console.log(`  - ${e.use} at ${e.basePath || 'default'}`));
}
