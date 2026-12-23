import { HttpPluginAdminClient } from '@synax-ai/sdk';

export interface ServerApiOptions {
  server?: string;
  authToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function hasConfiguredServer(options: ServerApiOptions): boolean {
  return Boolean(options.server ?? process.env.SYNAX_SERVER_URL);
}

export async function fetchServerApi(options: ServerApiOptions, path: string, init: RequestInit = {}): Promise<any> {
  const configuredServer = options.server ?? process.env.SYNAX_SERVER_URL;
  const base = (configuredServer ?? 'http://localhost:3000').replace(/\/$/, '');
  const authToken = options.authToken ?? (configuredServer ? process.env.SYNAX_AUTH_TOKEN : undefined);
  const headers = new Headers(init.headers);
  if (authToken) headers.set('authorization', `Bearer ${authToken}`);
  const configuredTimeoutMs = options.timeoutMs ?? Number(process.env.SYNAX_SERVER_TIMEOUT_MS || 30_000);
  const timeoutMs = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0 ? configuredTimeoutMs : 30_000;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${base}${path}`, { ...init, headers, signal: init.signal ?? controller.signal });
    const json = await readJson(response);
    if (!response.ok) throw new Error(json?.error ?? `Server returned ${response.status} for ${path}`);
    if (!json?.success) throw new Error(json?.error ?? `Request failed for ${path}`);
    return json.data;
  } catch (error) {
    if ((error as Error).name === 'AbortError')
      throw new Error(`Server request timed out after ${timeoutMs}ms for ${path}`);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function pluginAdminClient(options: ServerApiOptions, transport: 'cli' | 'agent' = 'cli') {
  const configuredServer = options.server ?? process.env.SYNAX_SERVER_URL ?? 'http://localhost:3000';
  const authToken = options.authToken ?? process.env.SYNAX_AUTH_TOKEN;
  return new HttpPluginAdminClient({
    baseUrl: configuredServer,
    authToken,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    transport,
  });
}

async function readJson(response: Response): Promise<any> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}
