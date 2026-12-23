import type { Hono } from 'hono';
import type { JsonObject } from '@nerax-ai/plugin';
import type { AnyModel } from '../protocol';
import type { CallerIdentity, EndpointProtocolCapabilities } from '../gateway';
import type { EndpointLanguageClient } from './language';

export type { EndpointLanguageClient } from './language';

import type { Logger } from '@nerax-ai/logger';

export interface EndpointContext {
  logger: Logger;
  language: EndpointLanguageClient;
  models(): AnyModel[];
  caller?(request?: unknown): CallerIdentity;
}

export type EndpointFactory = (options: JsonObject) => Endpoint;

/** Hono-backed registration surface offered by the Synax server. No runtime framework import. */
export type EndpointRouter = Pick<Hono, 'get' | 'post'>;

export interface Endpoint {
  basePath: string;
  protocol?: EndpointProtocolCapabilities;
  registerRoutes(app: EndpointRouter, ctx: EndpointContext): void;
}

export interface ApiContext {
  models(): AnyModel[];
}

export interface ApiPlugin {
  basePath: string;
  registerRoutes(app: EndpointRouter, ctx: ApiContext): void;
}

export type ApiPluginFactory = (options: JsonObject) => ApiPlugin;
