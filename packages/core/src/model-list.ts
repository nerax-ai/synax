import type {
  Provider,
  AnyModel,
  LanguageModelCapabilities,
  LanguageModelModality,
  GroupConfig,
  GroupMemberConfig,
  ModelCatalogEntry,
} from '@synax-ai/sdk';
import { getMemberPublicId, memberMatches } from './model-resolver';

/**
 * List all available models (group-level and specific models)
 */
export function listModels(groups: Map<string, GroupConfig>, providers: Map<string, Provider>): AnyModel[] {
  const models: AnyModel[] = [];

  for (const [groupId, group] of groups) {
    const dispatchableMemberIds = getDispatchableMemberIds(group.members);
    const groupMemberModels: AnyModel[] = [];

    for (const member of group.members) {
      const groupModel = getMemberModel(groupId, member, providers);
      if (groupModel) groupMemberModels.push(groupModel);
      const model = getMemberModel(groupId, member, providers, dispatchableMemberIds);
      if (model) {
        models.push(model);
      }
    }

    if (groupMemberModels.length > 0) {
      const groupModel = aggregateGroupModel(groupId, groupMemberModels);
      models.unshift(groupModel);
    }
  }

  return models;
}

export function listModelCatalog(
  groups: Map<string, GroupConfig>,
  providers: Map<string, Provider>,
): ModelCatalogEntry[] {
  const entries: ModelCatalogEntry[] = [];

  for (const [groupId, group] of groups) {
    const dispatchableMemberIds = getDispatchableMemberIds(group.members);
    const memberEntries = group.members
      .map((member) => getMemberCatalogEntry(groupId, member, providers, dispatchableMemberIds))
      .filter((entry): entry is ModelCatalogEntry => entry !== null);
    const hasAvailableMembers = group.members.some((member) =>
      Boolean((member.model ?? member.default) && providers.has(member.provider)),
    );

    entries.push({
      id: groupId,
      name: group.name ?? groupId,
      kind: 'group',
      groupId,
      health: hasAvailableMembers ? 'unknown' : 'unhealthy',
      available: hasAvailableMembers,
      metadata: group.options,
    });
    entries.push(...memberEntries);
  }

  return entries;
}

function getMemberModel(
  groupId: string,
  member: GroupMemberConfig,
  providers: Map<string, Provider>,
  dispatchableMemberIds?: Set<string>,
): AnyModel | null {
  const modelId = member.model ?? member.default;
  const publicId = getMemberPublicId(member);
  if (!modelId) return null;
  if (dispatchableMemberIds && (!publicId || !dispatchableMemberIds.has(publicId))) return null;

  const provider = providers.get(member.provider);
  if (provider?.decision && !provider.language) return null;
  const providerModel = provider?.models?.find((m) => m.id === modelId);

  return {
    ...(providerModel ?? {}),
    type: providerModel?.type ?? 'language',
    id: `${groupId}/${publicId}`,
    name: providerModel?.name ?? modelId,
    ...effectiveSpecs(providerModel, member),
  };
}

function getMemberCatalogEntry(
  groupId: string,
  member: GroupMemberConfig,
  providers: Map<string, Provider>,
  dispatchableMemberIds: Set<string>,
): ModelCatalogEntry | null {
  const modelId = member.model ?? member.default;
  const publicId = getMemberPublicId(member);
  if (!modelId || !publicId) return null;
  if (!dispatchableMemberIds.has(publicId)) return null;

  const provider = providers.get(member.provider);
  const providerModel = provider?.models?.find((m) => m.id === modelId);

  return {
    id: `${groupId}/${publicId}`,
    name: providerModel?.name ?? member.alias ?? member.id ?? modelId,
    kind: 'model',
    groupId,
    modelId: publicId,
    providerId: member.provider,
    capability: provider?.decision && !provider.language ? 'decision' : (providerModel?.type ?? 'language'),
    model:
      provider?.decision && !provider.language
        ? undefined
        : providerModel
          ? { ...providerModel, id: `${groupId}/${publicId}`, ...effectiveSpecs(providerModel, member) }
          : {
              id: `${groupId}/${publicId}`,
              name: member.alias ?? member.id ?? modelId,
              type: 'language',
              ...effectiveSpecs(undefined, member),
            },
    health: provider ? 'unknown' : 'unhealthy',
    available: Boolean(provider),
    metadata: member.metadata,
  };
}

const caps = ['tools', 'streaming', 'reasoning', 'temperature', 'jsonSchema', 'attachment'] as const;
function effectiveSpecs(model: AnyModel | undefined, member: GroupMemberConfig) {
  const local = member.metadata?.capabilities as LanguageModelCapabilities | undefined;
  const capabilities: LanguageModelCapabilities = {};
  for (const key of caps) {
    const a = model?.capabilities?.[key],
      b = local?.[key];
    if (a === false || b === false) capabilities[key] = false;
    else if (a === true || b === true) capabilities[key] = true;
  }
  const inputs = (member.metadata?.modalities as { input?: LanguageModelModality[] } | undefined)?.input;
  let allowed = model?.modalities?.input;
  if (Array.isArray(inputs) && inputs.every((x) => typeof x === 'string'))
    allowed = allowed ? allowed.filter((x) => inputs.includes(x)) : inputs;
  if (capabilities.attachment === false) allowed = allowed ? allowed.filter((x) => x === 'text') : ['text'];
  return {
    limits: declaredLimits(model, member),
    ...(Object.keys(capabilities).length ? { capabilities } : {}),
    ...(allowed ? { modalities: { ...model?.modalities, input: allowed } } : {}),
  };
}
export function declaredLimits(model?: AnyModel, member?: GroupMemberConfig) {
  const limits: NonNullable<AnyModel['limits']> = {};
  const configured = member?.metadata?.limits;
  const fallback = member?.options?.limits;
  for (const key of ['context', 'output'] as const) {
    const value = (configured as Record<string, unknown> | undefined)?.[key];
    const local = typeof value === 'number' ? value : (fallback as Record<string, unknown> | undefined)?.[key];
    const source = model?.limits?.[key];
    if (typeof local === 'number') limits[key] = Math.min(source ?? Infinity, local);
    else if (source !== undefined) limits[key] = source;
  }
  if (limits.context !== undefined && limits.output !== undefined)
    limits.output = Math.min(limits.context, limits.output);
  return Object.keys(limits).length ? limits : undefined;
}

function getDispatchableMemberIds(members: GroupMemberConfig[]): Set<string> {
  const ids = new Set<string>();
  for (const member of members) {
    const publicId = getMemberPublicId(member);
    if (!publicId) continue;
    const matches = members.filter((candidate) => memberMatches(candidate, publicId));
    if (matches.length === 1) ids.add(publicId);
  }
  return ids;
}

function aggregateGroupModel(groupId: string, memberModels: AnyModel[]): AnyModel {
  const limits: NonNullable<AnyModel['limits']> = {};
  for (const key of ['context', 'output'] as const) {
    const values = memberModels.map((m) => m.limits?.[key]);
    if (values.every((v): v is number => v !== undefined)) limits[key] = Math.max(...values);
  }
  const capabilities: LanguageModelCapabilities = {};
  for (const key of caps) {
    const values = memberModels.map((m) => m.capabilities?.[key]);
    if (values.includes(true)) capabilities[key] = true;
    else if (values.every((v) => v === false)) capabilities[key] = false;
  }
  return {
    type: 'language',
    id: groupId,
    name: groupId,
    ...(Object.keys(limits).length ? { limits } : {}),
    capabilities,
  } as AnyModel;
}
