import type { CallerIdentity, PluginAdminContext, PluginAdminGrant } from '@synax-ai/sdk';
import type { ServerConfig } from './types';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const DEFAULT_AUTHENTICATED_CALLER_HEADER = 'x-synax-authenticated-caller';
const DEFAULT_HOST_ASSERTED_CALLER_HEADER = 'x-synax-caller-id';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function managementAllowed(c: any, config: ServerConfig): boolean {
  if (hasManagementAuth(c, config)) return true;
  if (!isLocalRequest(c)) return false;
  if (isCrossSiteBrowserWrite(c)) return false;
  return true;
}

export function hasManagementAuth(c: any, config: ServerConfig): boolean {
  if (config.management?.allowRemote !== true || !config.management.authToken) return false;
  const header = c.req.header('authorization');
  const token = parseBearerToken(header);
  if (!token) return false;
  return constantTimeEqual(token, config.management.authToken);
}

export function isLocalRequest(c: any): boolean {
  return isLocalAddress(c.env?.remoteAddress);
}

export function isLocalAddress(rawAddress: string | undefined | null): boolean {
  if (!rawAddress) return false;
  const address = normalizeAddress(rawAddress);
  if (LOCAL_HOSTS.has(address)) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address)) return true;
  return address.startsWith('::ffff:127.');
}

export function resolveCallerIdentity(request: unknown, config: ServerConfig): CallerIdentity {
  if (config.caller?.trustHeaders !== true) return { source: 'unknown' };
  const authenticatedHeader = config.caller?.authenticatedHeader ?? DEFAULT_AUTHENTICATED_CALLER_HEADER;
  const hostAssertedHeader = config.caller?.hostAssertedHeader ?? DEFAULT_HOST_ASSERTED_CALLER_HEADER;
  const authenticated = getRequestHeader(request, authenticatedHeader);
  if (authenticated) return { id: authenticated, source: 'server_authenticated' };
  const hostAsserted = getRequestHeader(request, hostAssertedHeader);
  if (hostAsserted) return { id: hostAsserted, source: 'host_asserted' };
  return { source: 'unknown' };
}

export function resolvePluginAdminContext(c: any, config: ServerConfig): PluginAdminContext {
  rejectCredentialQuery(c.req.url);
  if (!isAllowedPluginOrigin(c, config)) throw pluginSecurityError('Cross-origin plugin administration is forbidden');
  const local = isLocalRequest(c);
  if (!local && !isSecureManagementTransport(c, config)) {
    throw pluginSecurityError('Non-loopback plugin administration requires TLS or a trusted terminating proxy');
  }
  const token = parseBearerToken(c.req.header('authorization'));
  if (token) {
    const principal = config.management?.principals?.find((entry) => constantTimeEqual(token, entry.token));
    if (principal) {
      const grants = principal.grants ?? (principal.kind === 'agent' ? agentGrants() : allPluginGrants());
      return { principalId: principal.id, grants: [...grants], transport: pluginTransport(c) };
    }
    if (config.management?.allowRemote === true && config.management.authToken && constantTimeEqual(token, config.management.authToken)) {
      return { principalId: 'operator', grants: allPluginGrants(), transport: pluginTransport(c) };
    }
    throw pluginSecurityError('Invalid plugin administration credential');
  }
  if (local) return { principalId: 'local', grants: allPluginGrants(), transport: pluginTransport(c) };
  throw pluginSecurityError('Plugin administration credential is required');
}

export function pluginAdminGrantIsCurrent(
  context: PluginAdminContext,
  config: ServerConfig,
  grant: PluginAdminGrant,
): boolean {
  if (!context.grants.includes(grant)) return false;
  if (context.principalId === 'local') return true;
  if (context.principalId === 'operator') {
    return config.management?.allowRemote === true && Boolean(config.management.authToken);
  }
  const principal = config.management?.principals?.find((entry) => entry.id === context.principalId);
  if (!principal) return false;
  const grants = principal.grants ?? (principal.kind === 'agent' ? agentGrants() : allPluginGrants());
  return grants.includes(grant);
}

export function isSecureManagementTransport(c: any, config: ServerConfig): boolean {
  if (new URL(c.req.url).protocol === 'https:') return true;
  const proxy = config.management?.trustedProxy;
  if (!proxy || !proxy.addresses.some((address) => isSameAddress(address, c.env?.remoteAddress))) return false;
  const header = proxy.forwardedProtoHeader ?? 'x-forwarded-proto';
  return c.req.header(header)?.split(',')[0]?.trim().toLowerCase() === 'https';
}

function parseBearerToken(header: string | undefined | null): string | undefined {
  const match = header?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

function constantTimeEqual(a: string, b: string): boolean {
  const max = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < max; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function isCrossSiteBrowserWrite(c: any): boolean {
  const method = c.req.method?.toUpperCase?.() ?? 'GET';
  if (SAFE_METHODS.has(method)) return false;
  const origin = c.req.header('origin');
  if (origin && !isSameOrigin(c, origin)) return true;
  const fetchSite = c.req.header('sec-fetch-site');
  return fetchSite === 'cross-site';
}

function isSameOrigin(c: any, origin: string): boolean {
  try {
    const originUrl = new URL(origin);
    const host = c.req.header('host');
    if (!host) return false;
    return normalizeHostPort(originUrl.host) === normalizeHostPort(host);
  } catch {
    return false;
  }
}

function normalizeHostPort(value: string): string {
  return value.toLowerCase().replace(/^\[(::1)\]/, '$1');
}

function normalizeAddress(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']');
    return closing === -1 ? trimmed : trimmed.slice(1, closing);
  }
  return trimmed;
}

function isAllowedPluginOrigin(c: any, config: ServerConfig): boolean {
  const origin = c.req.header('origin');
  if (!origin) return true;
  if (isSameOrigin(c, origin)) return true;
  return (config.management?.allowedOrigins ?? []).some((allowed) => {
    try {
      return new URL(allowed).origin === new URL(origin).origin;
    } catch {
      return false;
    }
  });
}

function rejectCredentialQuery(rawUrl: string): void {
  const url = new URL(rawUrl);
  for (const key of url.searchParams.keys()) {
    if (/(?:token|credential|authorization|api[-_]?key|access[-_]?token)/i.test(key)) {
      throw pluginSecurityError('Credentials are forbidden in plugin administration URLs');
    }
  }
}

function pluginTransport(c: any): PluginAdminContext['transport'] {
  const requested = c.req.header('x-synax-plugin-client');
  return requested === 'agent' || requested === 'web' || requested === 'cli' ? requested : 'http';
}

function allPluginGrants(): PluginAdminGrant[] {
  return ['plugins.inspect', 'plugins.observe', 'plugins.manage'];
}

function agentGrants(): PluginAdminGrant[] {
  return ['plugins.inspect', 'plugins.observe'];
}

function isSameAddress(expected: string, actual: string | undefined | null): boolean {
  return Boolean(actual) && normalizeAddress(expected) === normalizeAddress(actual!);
}

function pluginSecurityError(message: string): Error {
  return Object.assign(new Error(message), { code: 'transport_security' });
}

function getRequestHeader(request: unknown, name: string): string | undefined {
  if (!request || !name) return undefined;
  const normalized = name.toLowerCase();
  const source = request as {
    header?: (key: string) => string | undefined | null;
    req?: { header?: (key: string) => string | undefined | null; raw?: { headers?: Headers } };
    raw?: { headers?: Headers };
    headers?: Headers | Record<string, string | undefined>;
  };

  const direct = source.header?.(name) ?? source.header?.(normalized);
  if (direct) return direct;
  const reqHeader = source.req?.header?.(name) ?? source.req?.header?.(normalized);
  if (reqHeader) return reqHeader;

  const headers = source.headers ?? source.raw?.headers ?? source.req?.raw?.headers;
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? (headers as Headers).get(normalized) ?? undefined;
  }
  const record = headers as Record<string, string | undefined>;
  return record[name] ?? record[normalized];
}
