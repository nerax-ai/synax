import type { GroupMember } from '@synax-ai/sdk';

export function candidatePassthroughKey(member: GroupMember): string {
  return `${member.providerId}\u0000${member.id ?? ''}\u0000${member.modelId ?? ''}`;
}
