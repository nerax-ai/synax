import type { PriceList } from './costs';
import type { JsonObject } from '@nerax-ai/plugin';
import type { GatewayAuthorizationConfig, PluginAdminGrant, ProviderConfig, GroupConfig } from '@synax-ai/sdk';
import type { TelemetryStoreOptions } from './telemetry-store';

export interface EndpointConfig {
  use: string;
  basePath?: string;
  options?: JsonObject;
}

export interface ServerConfig {
  prices?: PriceList;
  appName?: string;
  plugins?: string[];
  providers?: ProviderConfig[];
  groups?: GroupConfig[];
  endpoints?: EndpointConfig[];
  api?: EndpointConfig[];
  management?: {
    allowRemote?: boolean;
    authToken?: string;
    principals?: Array<{
      id: string;
      token: string;
      kind?: 'operator' | 'agent';
      grants?: PluginAdminGrant[];
    }>;
    allowedOrigins?: string[];
    trustedProxy?: {
      addresses: string[];
      forwardedProtoHeader?: string;
    };
    pluginSubscriptions?: {
      global?: number;
      perPrincipal?: number;
      creationsPerMinute?: number;
      idleTimeoutMs?: number;
      maximumLifetimeMs?: number;
      snapshotBytes?: number;
    };
  };
  pluginRuntime?: {
    runtimeDomainId: string;
    profileId: string;
    bootstrap?: {
      sourceDigest: string;
      state: 'pending' | 'complete' | 'failed';
      completionRevision?: number;
      error?: string;
    };
  };
  caller?: {
    trustHeaders?: boolean;
    authenticatedHeader?: string;
    hostAssertedHeader?: string;
  };
  authorization?: GatewayAuthorizationConfig;
  telemetry?: TelemetryStoreOptions;
  startup?: {
    timeoutMs?: number;
    pluginLoadTimeoutMs?: number;
    providerLoadTimeoutMs?: number;
    endpointLoadTimeoutMs?: number;
    apiLoadTimeoutMs?: number;
  };
  network?: {
    allowLoopbackPluginEgress?: boolean;
  };
}

export interface ConfigStore {
  getConfig(): Promise<ServerConfig>;
  updateConfig(config: ServerConfig): Promise<void>;
  addProvider(provider: ProviderConfig): Promise<void>;
  updateProvider(id: string, provider: ProviderConfig): Promise<boolean>;
  removeProvider(id: string): Promise<boolean>;
  addGroup(group: GroupConfig): Promise<void>;
  updateGroup(id: string, group: GroupConfig): Promise<boolean>;
  removeGroup(id: string): Promise<boolean>;
  addEndpoint(endpoint: EndpointConfig): Promise<void>;
  removeEndpoint(use: string): Promise<boolean>;
}
