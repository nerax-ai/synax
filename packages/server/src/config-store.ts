import type { ProviderConfig, GroupConfig } from '@synax-ai/sdk';
import type { ConfigStore, ServerConfig, EndpointConfig } from './types';
import { createStorage, createStorageDir, type StorageDir } from '@nerax-ai/storage';
import { basename, dirname, join } from 'path';
import { assertEndpointPathAvailable } from './route-slot';

function emptyConfig(): ServerConfig {
  return { providers: [], groups: [], plugins: [], endpoints: [], api: [] };
}

function normalizeConfig(config: ServerConfig | undefined): ServerConfig {
  return {
    ...emptyConfig(),
    ...config,
    providers: config?.providers ?? [],
    groups: config?.groups ?? [],
    plugins: config?.plugins ?? [],
    endpoints: config?.endpoints ?? [],
    api: config?.api ?? [],
  };
}

export class FileConfigStore implements ConfigStore {
  readonly path: string;
  private readonly dir: StorageDir;
  private readonly file: string;

  constructor(path: string);
  constructor(dir: StorageDir, file?: string);
  constructor(pathOrDir: string | StorageDir, file = 'synax.json') {
    if (typeof pathOrDir === 'string') {
      this.dir = createStorageDir(dirname(pathOrDir));
      this.file = basename(pathOrDir);
    } else {
      this.dir = pathOrDir;
      this.file = file;
    }
    this.path = join(this.dir.path, this.file);
  }

  static forApp(appName = 'synax'): FileConfigStore {
    return new FileConfigStore(createStorage(appName).config, 'synax.json');
  }

  async getConfig(): Promise<ServerConfig> {
    return normalizeConfig(await this.dir.readJSON<ServerConfig>(this.file));
  }

  async updateConfig(config: ServerConfig): Promise<void> {
    await this.dir.writeJSON(this.file, normalizeConfig(config));
  }

  async addProvider(provider: ProviderConfig): Promise<void> {
    await this.updateDocument((config) => ({
      ...config,
      providers: [...(config.providers ?? []), provider],
    }));
  }

  async updateProvider(id: string, provider: ProviderConfig): Promise<boolean> {
    return this.updateItem('providers', (p) => p.id === id, provider);
  }

  async removeProvider(id: string): Promise<boolean> {
    return this.removeItem('providers', (p) => p.id === id);
  }

  async addGroup(group: GroupConfig): Promise<void> {
    await this.updateDocument((config) => ({
      ...config,
      groups: [...(config.groups ?? []), group],
    }));
  }

  async updateGroup(id: string, group: GroupConfig): Promise<boolean> {
    return this.updateItem('groups', (g) => g.id === id, group);
  }

  async removeGroup(id: string): Promise<boolean> {
    return this.removeItem('groups', (g) => g.id === id);
  }

  async addEndpoint(endpoint: EndpointConfig): Promise<void> {
    await this.updateDocument((config) => {
      assertEndpointPathAvailable(config, endpoint);
      return { ...config, endpoints: [...(config.endpoints ?? []), endpoint] };
    });
  }

  async removeEndpoint(use: string): Promise<boolean> {
    return this.removeItem('endpoints', (e) => e.use === use);
  }

  private async updateItem<K extends keyof ServerConfig>(
    key: K,
    predicate: (item: any) => boolean,
    newItem: any
  ): Promise<boolean> {
    const existing = await this.getConfig();
    if (!(((existing[key] as any[]) ?? []).some(predicate))) return false;

    let updated = false;
    await this.updateDocument((config) => {
      const arr = ((config[key] as any[]) ?? []);
      const idx = arr.findIndex(predicate);
      if (idx === -1) return config;
      const nextArr = [...arr];
      nextArr[idx] = newItem;
      updated = true;
      return { ...config, [key]: nextArr };
    });
    return updated;
  }

  private async removeItem<K extends keyof ServerConfig>(
    key: K,
    predicate: (item: any) => boolean
  ): Promise<boolean> {
    const existing = await this.getConfig();
    if (!(((existing[key] as any[]) ?? []).some(predicate))) return false;

    let removed = false;
    await this.updateDocument((config) => {
      const arr = ((config[key] as any[]) ?? []);
      const idx = arr.findIndex(predicate);
      if (idx === -1) return config;
      removed = true;
      return { ...config, [key]: arr.filter((_, itemIndex) => itemIndex !== idx) };
    });
    return removed;
  }

  private async updateDocument(updater: (config: ServerConfig) => ServerConfig): Promise<ServerConfig> {
    return this.dir.updateJSON<ServerConfig>(this.file, emptyConfig(), (current) =>
      normalizeConfig(updater(normalizeConfig(current)))
    );
  }
}
