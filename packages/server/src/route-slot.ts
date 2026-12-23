import type { PluginPendingRestartState } from '@synax-ai/sdk';
import type { EndpointConfig, ServerConfig } from './types';

export class PluginRouteConflictError extends Error {
  readonly code = 'plugin_route_conflict';
  constructor(basePath: string) {
    super(`Plugin route conflict at ${basePath}`);
  }
}

/** Check only explicit configuration paths; unresolved plugin defaults are checked against live slots. */
export function assertEndpointPathAvailable(config: ServerConfig, endpoint: EndpointConfig): void {
  if (!endpoint.basePath) return;
  const path = normalizeBasePath(endpoint.basePath);
  if (
    (config.endpoints ?? []).some(
      (entry) => entry.use !== endpoint.use && entry.basePath && normalizeBasePath(entry.basePath) === path,
    ) ||
    (config.api ?? []).some(
      (entry) => entry.basePath && normalizeBasePath(`/api${normalizeBasePath(entry.basePath)}`) === path,
    )
  ) {
    throw new PluginRouteConflictError(path);
  }
}

export class SynaxRouteSlot {
  readonly basePath: string;
  #target?: {
    generation: number;
    instanceId: string;
    fetch(request: Request, env?: unknown): Response | Promise<Response>;
  };
  #pending?: PluginPendingRestartState;

  constructor(
    basePath: string,
    readonly owner: string,
  ) {
    this.basePath = normalizeBasePath(basePath);
  }

  get generation(): number | undefined {
    return this.#target?.generation;
  }

  get instanceId(): string | undefined {
    return this.#target?.instanceId;
  }

  publish(
    owner: string,
    target: {
      generation: number;
      instanceId: string;
      fetch(request: Request, env?: unknown): Response | Promise<Response>;
    },
  ): void {
    this.assertOwner(owner);
    this.#target = target;
    if (this.#pending) this.#pending = { ...this.#pending, confirmation: 'applied' };
  }

  assertOwner(owner: string): void {
    if (owner !== this.owner) throw new PluginRouteConflictError(this.basePath);
  }

  tombstone(generation?: number): void {
    if (generation !== undefined && this.#target?.generation !== generation) return;
    this.#target = undefined;
  }

  pendingRestart(input: Omit<PluginPendingRestartState, 'state' | 'restartOwner' | 'restartAction' | 'confirmation'>) {
    return (this.#pending = {
      state: 'pending_restart',
      restartOwner: 'synax-server',
      restartAction: 'restart',
      confirmation: 'pending',
      ...input,
    });
  }

  status(): PluginPendingRestartState | undefined {
    return this.#pending ? structuredClone(this.#pending) : undefined;
  }

  dispatch(request: Request, env?: unknown): Response | Promise<Response> {
    const target = this.#target;
    if (!target) {
      return Response.json(
        { success: false, error: 'Plugin route target is unavailable', code: 'plugin_route_tombstone' },
        { status: 410 },
      );
    }
    return target.fetch(request, env);
  }
}

export function mountSynaxRouteSlot(app: any, slot: SynaxRouteSlot): void {
  app.all(slot.basePath, (c: any) => slot.dispatch(c.req.raw, c.env));
  app.all(slot.basePath === '/' ? '/*' : `${slot.basePath}/*`, (c: any) => slot.dispatch(c.req.raw, c.env));
}

export function normalizeBasePath(value: string): string {
  if (!value.startsWith('/') || value.includes('..') || value.includes('\\')) {
    throw new Error(`Invalid plugin route base path: ${value}`);
  }
  return value.replace(/\/+$/, '') || '/';
}
