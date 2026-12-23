import type { GroupConfig, GroupMemberConfig } from '@synax-ai/sdk';

export interface ResolvedGroup {
  groupId: string;
  group: GroupConfig;
  requiredModel?: string;
  requiredMember?: GroupMemberConfig;
}

function getIgnoreCaseEntry<V>(map: Map<string, V>, key: string, index?: Map<string, string>): [string, V] | undefined {
  const exact = map.get(key);
  if (exact) return [key, exact];
  const lower = key.toLowerCase();
  const indexedKey = index?.get(lower);
  if (indexedKey) {
    const indexed = map.get(indexedKey);
    if (indexed) return [indexedKey, indexed];
  }
  for (const [k, v] of map) {
    if (k.toLowerCase() === lower) return [k, v];
  }
  return undefined;
}

/**
 * Resolve model ID to group configuration (case-insensitive).
 * Patterns:
 * - "group-id" → group decides model (uses default)
 * - "group-id/model-id" → specific model within group
 */
export function resolveModel(
  groups: Map<string, GroupConfig>,
  modelId: string,
  groupIdIndex?: Map<string, string>,
): ResolvedGroup {
  const slashIdx = modelId.indexOf('/');

  if (slashIdx === -1) {
    const entry = getIgnoreCaseEntry(groups, modelId, groupIdIndex);
    if (!entry) throw new Error(`Group '${modelId}' not found`);
    return { groupId: entry[0], group: entry[1] };
  }

  const groupId = modelId.slice(0, slashIdx);
  const requiredModel = modelId.slice(slashIdx + 1);
  const entry = getIgnoreCaseEntry(groups, groupId, groupIdIndex);
  if (!entry) throw new Error(`Group '${groupId}' not found`);
  if (!requiredModel) throw new Error(`Model is required after group prefix: ${modelId}`);
  const [resolvedGroupId, group] = entry;

  const matches = group.members.filter((member) => memberMatches(member, requiredModel));
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous model '${requiredModel}' in group '${groupId}'. Configure unique member ids or aliases.`,
    );
  }

  return { groupId: resolvedGroupId, group, requiredModel, requiredMember: matches[0] };
}

export function getMemberPublicId(member: GroupMemberConfig): string | undefined {
  return member.id ?? member.alias ?? member.model ?? member.default;
}

export function memberMatches(member: GroupMemberConfig, requestedModel: string): boolean {
  const identities = [member.id, member.alias, member.model, member.default].filter(Boolean);
  return identities.some((identity) => identity === requestedModel);
}
