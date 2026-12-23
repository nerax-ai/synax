import { isValidPluginId } from '@nerax-ai/plugin/contracts';
import {
  type ContributionBinding,
  type ContributionHostContext,
  type EffectScope,
  type JsonObject,
  type ContributionLease,
  type DeclarativePluginContext,
} from '@nerax-ai/plugin';
import type { Dispatcher } from '../dispatcher';
import type { ApiPlugin, Endpoint } from '../endpoint';
import type { Provider } from '../provider';
import type { Logger } from './types';

export const SYNAX_CONTRIBUTION_TYPES = ['provider', 'dispatcher', 'endpoint', 'api'] as const;
export type SynaxContributionType = (typeof SYNAX_CONTRIBUTION_TYPES)[number];

export function isSynaxContributionType(value: string): value is SynaxContributionType {
  return (SYNAX_CONTRIBUTION_TYPES as readonly string[]).includes(value);
}

export interface SynaxContributionMap {
  provider: Provider;
  dispatcher: Dispatcher;
  endpoint: Endpoint;
  api: ApiPlugin;
}

export interface SynaxContributionHostContext<TValue = unknown>
  extends ContributionHostContext<TValue>, Pick<EffectScope, 'defer' | 'acquire'> {
  readonly instanceId: string;
  readonly logger: Logger;
}

export type SynaxContributionBinding<TType extends SynaxContributionType> = ContributionBinding<
  TType,
  SynaxContributionMap[TType],
  SynaxContributionHostContext
>;

export type SynaxPluginContext = Omit<DeclarativePluginContext, 'bind'> & {
  bind<TType extends SynaxContributionType>(binding: SynaxContributionBinding<TType>): void;
};

export type SynaxContributionLease<TType extends SynaxContributionType> = ContributionLease<
  SynaxContributionMap[TType],
  SynaxContributionHostContext<SynaxContributionMap[TType]>
>;

export interface SynaxContributionReference {
  pluginId: string;
  contributionId: string;
  canonicalId: string;
}

export function parseSynaxPluginId(pluginId: string): string {
  if (!isValidPluginId(pluginId)) throw new Error(`Synax plugin id must be canonical: ${pluginId}`);
  return pluginId;
}

export function parseSynaxContributionReference(reference: string): SynaxContributionReference {
  const separator = reference.lastIndexOf('/');
  if (separator <= 0 || separator === reference.length - 1) {
    throw new Error(`Synax contribution reference must be canonical: ${reference}`);
  }
  const pluginId = reference.slice(0, separator);
  const contributionId = reference.slice(separator + 1);
  if (
    pluginId !== pluginId.trim() ||
    pluginId.includes('..') ||
    pluginId.includes('\\') ||
    pluginId.includes(':') ||
    !isValidPluginId(pluginId) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(contributionId)
  ) {
    throw new Error(`Synax contribution reference must be canonical: ${reference}`);
  }
  return { pluginId, contributionId, canonicalId: reference };
}
