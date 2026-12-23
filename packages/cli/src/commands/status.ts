import { Command } from 'commander';
import { fetchServerApi } from '../server-api.js';

interface CommonOptions {
  server?: string;
  authToken?: string;
  json?: boolean;
  noColor?: boolean;
}

interface LogsOptions extends CommonOptions {
  limit?: string;
  since?: string;
  operationId?: string;
  entityId?: string;
}

interface StatsOptions extends CommonOptions {
  from?: string;
  to?: string;
  groupBy?: string;
}

type StatusItem = { id: string; display?: string; health?: string };
type StatusData = {
  runtime?: { display?: string };
  providers?: StatusItem[];
  groups?: StatusItem[];
  dispatchers?: StatusItem[];
};

export function registerRuntimeCommands(program: Command) {
  program
    .command('status')
    .description('Show runtime status from a Synax server')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token for remote management APIs')
    .option('--json', 'Print JSON')
    .option('--no-color', 'Disable color output')
    .action(async (opts: CommonOptions) => {
      const data = await fetchServerApi(opts, '/api/runtime/status');
      printStatus(data, opts);
    });

  program
    .command('logs')
    .description('Show operation and lifecycle logs from a Synax server')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token for remote management APIs')
    .option('--limit <count>', 'Maximum log events to show')
    .option('--since <timestamp>', 'Only show events at or after this timestamp')
    .option('--operation-id <id>', 'Filter by operation ID')
    .option('--entity-id <id>', 'Filter by entity ID')
    .option('--json', 'Print JSON')
    .option('--no-color', 'Disable color output')
    .action(async (opts: LogsOptions) => {
      const params = new URLSearchParams();
      if (opts.limit) params.set('limit', opts.limit);
      if (opts.since) params.set('since', opts.since);
      if (opts.operationId) params.set('operationId', opts.operationId);
      if (opts.entityId) params.set('entityId', opts.entityId);
      const data = await fetchServerApi(opts, `/api/operations?${params}`);
      printLogs(data, opts);
    });

  program
    .command('cancel')
    .description('Cancel a running operation on a Synax server')
    .argument('<operation-id>', 'Operation ID')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token for remote management APIs')
    .option('--json', 'Print JSON')
    .option('--no-color', 'Disable color output')
    .action(async (operationId: string, opts: CommonOptions) => {
      const data = await fetchServerApi(opts, `/api/operations/${encodeURIComponent(operationId)}/cancel`, {
        method: 'POST',
      });
      printCancel(data, opts);
    });

  program
    .command('stats')
    .description('Show request and token analytics from a Synax server')
    .option('--server <url>', 'Server URL')
    .option('--auth-token <token>', 'Bearer token for remote management APIs')
    .option('--from <timestamp>', 'Window start timestamp')
    .option('--to <timestamp>', 'Window end timestamp')
    .option('--group-by <dimension>', 'Group by group, provider, model, or dispatcher')
    .option('--json', 'Print JSON')
    .option('--no-color', 'Disable color output')
    .action(async (opts: StatsOptions) => {
      const params = new URLSearchParams();
      if (opts.from) params.set('from', opts.from);
      if (opts.to) params.set('to', opts.to);
      if (opts.groupBy) params.set('groupBy', opts.groupBy);
      const data = await fetchServerApi(opts, `/api/analytics/summary?${params}`);
      printStats(data, opts);
    });
}

function printStatus(data: StatusData, opts: CommonOptions): void {
  if (opts.json) return printJson(data);
  console.log(`Runtime: ${data.runtime?.display ?? 'unknown'}`);
  for (const provider of data.providers ?? []) {
    console.log(`Provider ${provider.id}: ${provider.display} (${provider.health})`);
  }
  for (const group of data.groups ?? []) {
    console.log(`Group ${group.id}: ${group.display} (${group.health})`);
  }
  for (const dispatcher of data.dispatchers ?? []) {
    console.log(`Dispatcher ${dispatcher.id}: ${dispatcher.display} (${dispatcher.health})`);
  }
}

function printLogs(data: any, opts: LogsOptions): void {
  if (opts.json) return printJson(data);
  if (data.coverage?.isPartial) {
    console.log(`Partial logs: retained from ${data.coverage.oldestAvailableAt ?? 'unknown'}`);
  }
  if (!data.events?.length) {
    console.log('No operation logs');
    return;
  }
  for (const event of data.events) {
    const message = event.log?.message ?? event.operation?.step ?? event.type;
    console.log(`${event.timestamp} ${event.operationId ?? '-'} ${message}`);
  }
}

function printCancel(data: any, opts: CommonOptions): void {
  if (opts.json) return printJson(data);
  console.log(`Operation ${data.operationId ?? '-'}: ${data.result ?? 'unknown'}`);
}

function printStats(data: any, opts: StatsOptions): void {
  if (opts.json) return printJson(data);
  if (data.coverage?.isPartial) console.log('Partial stats: retained telemetry window is incomplete');
  console.log(`Requests: ${data.requestCount ?? 0}`);
  console.log(`RPM: ${formatNumber(data.rpm)}`);
  console.log(`Current concurrency: ${data.currentConcurrency ?? 0}`);
  console.log(`Tokens: ${data.tokenTotal ?? 0}`);
  console.log(`TPM: ${formatNumber(data.tpm)}`);
  console.log(`Success rate: ${formatPercent(data.successRate)}`);
  console.log(`Failure rate: ${formatPercent(data.failureRate)}`);
}

function printJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function formatNumber(value: unknown): string {
  return typeof value === 'number' ? value.toFixed(2) : '0.00';
}

function formatPercent(value: unknown): string {
  return typeof value === 'number' ? `${(value * 100).toFixed(1)}%` : '0.0%';
}
