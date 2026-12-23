import type { ServerConfig } from './types';

export const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;

export type StartupTimeoutKind = 'pluginLoad' | 'providerLoad' | 'endpointLoad' | 'apiLoad';

export function getStartupTimeoutMs(config: ServerConfig, kind: StartupTimeoutKind): number {
  const specific = config.startup?.[`${kind}TimeoutMs` as keyof NonNullable<ServerConfig['startup']>];
  const value = typeof specific === 'number' ? specific : config.startup?.timeoutMs;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return DEFAULT_STARTUP_TIMEOUT_MS;
  return value;
}

export function withStartupTimeout<T>(work: T | Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    Promise.resolve(work).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
