import type { TelemetryQuery } from './telemetry-store';

export function parseTelemetryQuery(rawUrl: string): TelemetryQuery {
  const params = new URL(rawUrl).searchParams;
  return {
    cursor: optionalString(params.get('cursor')),
    since: optionalNumber(params.get('since')),
    limit: optionalNumber(params.get('limit')),
    type: optionalString(params.get('type')) as TelemetryQuery['type'],
    requestId: optionalString(params.get('requestId')),
    groupId: optionalString(params.get('groupId')),
    providerId: optionalString(params.get('providerId')),
    operationId: optionalString(params.get('operationId')),
  };
}

export function parseAnalyticsWindow(rawUrl: string) {
  const params = new URL(rawUrl).searchParams;
  return {
    from: optionalNumber(params.get('from')),
    to: optionalNumber(params.get('to')),
    intervalMs: optionalNumber(params.get('intervalMs')),
    groupBy: optionalString(params.get('groupBy')) as 'group' | 'provider' | 'model' | 'dispatcher' | undefined,
  };
}

export function parseOperationQuery(rawUrl: string) {
  const params = new URL(rawUrl).searchParams;
  return {
    entityKind: optionalString(params.get('entityKind')),
    entityId: optionalString(params.get('entityId')),
    status: optionalString(params.get('status')),
  };
}

export function matchesOperationQuery(
  event: { operation?: { entityKind: string; entityId: string; result?: string } },
  query: ReturnType<typeof parseOperationQuery>,
): boolean {
  if (query.entityKind && event.operation?.entityKind !== query.entityKind) return false;
  if (query.entityId && event.operation?.entityId !== query.entityId) return false;
  if (query.status && event.operation?.result !== query.status) return false;
  return true;
}

function optionalString(value: string | null): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

function optionalNumber(value: string | null): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
