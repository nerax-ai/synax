import type {
  CallerIdentity,
  GatewayAccessRule,
  GatewayAuthorizationConfig,
  GatewayGroupAuthorizationRule,
  GatewayRequestEnvelope,
  GroupMember,
  PolicyHook,
} from '@synax-ai/sdk';
import { getMemberPublicId } from './model-resolver';

export class AuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthorizationError';
  }
}

export function createAuthorizationPolicy(config: GatewayAuthorizationConfig = {}): PolicyHook {
  return (envelope, candidates) => {
    try {
      return authorizeGatewayRequest(config, envelope, candidates);
    } catch (error) {
      if (!(error instanceof AuthorizationError)) throw error;
      return {
        rejection: {
          kind: 'deny',
          reason: error.message,
          policyId: 'authorization',
          scope: `group:${envelope.groupId}`,
        },
      };
    }
  };
}

export function authorizeGatewayRequest(
  config: GatewayAuthorizationConfig,
  envelope: GatewayRequestEnvelope,
  candidates: GroupMember[],
) {
  const groupRule = findGroupRule(config, envelope.groupId);
  if (!groupRule) return;

  assertAccess(groupRule, envelope.caller, `Caller is not authorized for group: ${envelope.groupId}`);

  const deniedModels = candidates.filter((candidate) => {
    const rule = findModelRule(groupRule, candidate);
    return rule && !isAllowed(rule, envelope.caller);
  });
  if (deniedModels.length > 0) {
    if (envelope.requiredModel) {
      throw new AuthorizationError(`Caller is not authorized for model: ${envelope.groupId}/${envelope.requiredModel}`);
    }
    const allowedCandidates = candidates.filter((candidate) => !deniedModels.includes(candidate));
    if (allowedCandidates.length === 0) {
      throw new AuthorizationError(`Caller is not authorized for any model in group: ${envelope.groupId}`);
    }
    return { candidates: allowedCandidates };
  }
}

function findGroupRule(config: GatewayAuthorizationConfig, groupId: string): GatewayGroupAuthorizationRule | undefined {
  const groups = config.groups;
  if (!groups) return undefined;
  if (groups[groupId]) return groups[groupId];
  const normalizedGroupId = groupId.toLowerCase();
  const key = Object.keys(groups).find((candidate) => candidate.toLowerCase() === normalizedGroupId);
  return key ? groups[key] : undefined;
}

function findModelRule(
  groupRule: GatewayGroupAuthorizationRule,
  candidate: GroupMember,
): GatewayAccessRule | undefined {
  const modelRules = groupRule.models;
  if (!modelRules) return undefined;
  const keys = [
    candidate.id,
    candidate.alias,
    candidate.modelId,
    candidate.config?.id,
    candidate.config?.alias,
    candidate.config?.model,
    candidate.config?.default,
    candidate.config ? getMemberPublicId(candidate.config) : undefined,
  ].filter((key): key is string => Boolean(key));
  for (const key of keys) {
    if (modelRules[key]) return modelRules[key];
    const normalizedKey = Object.keys(modelRules).find(
      (candidateKey) => candidateKey.toLowerCase() === key.toLowerCase(),
    );
    if (normalizedKey) return modelRules[normalizedKey];
  }
  return undefined;
}

function assertAccess(rule: GatewayAccessRule, caller: CallerIdentity | undefined, message: string): void {
  if (!isAllowed(rule, caller)) throw new AuthorizationError(message);
}

function isAllowed(rule: GatewayAccessRule, caller: CallerIdentity | undefined): boolean {
  const source = caller?.source ?? 'unknown';
  if (source === 'unknown' && rule.allowUnknown === true) return true;
  if (rule.callerSources?.includes(source)) return true;
  if (caller?.id && rule.callerIds?.includes(caller.id)) return true;
  return !rule.callerIds?.length && !rule.callerSources?.length && rule.allowUnknown !== false;
}
