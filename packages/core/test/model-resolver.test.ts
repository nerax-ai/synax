import { describe, it, expect } from 'bun:test';
import { resolveModel } from '../src/model-resolver';
import type { GroupConfig } from '@synax/sdk';

describe('resolveModel', () => {
  const mockGroups = new Map<string, GroupConfig>([
    [
      'chat',
      {
        id: 'chat',
        members: [
          { id: 'fast', provider: 'openai', default: 'gpt-4o' },
          { alias: 'sonnet', provider: 'anthropic', model: 'claude-3-5-sonnet' },
        ],
      },
    ],
    [
      'embeddings',
      {
        id: 'embeddings',
        members: [{ provider: 'openai', default: 'text-embedding-3-small' }],
      },
    ],
  ]);

  describe('resolve', () => {
    it('should resolve group-id to group without requiredModel', () => {
      const result = resolveModel(mockGroups, 'chat');

      expect(result.groupId).toBe('chat');
      expect(result.group).toBeDefined();
      expect(result.group.id).toBe('chat');
      expect(result.requiredModel).toBeUndefined();
    });

    it('should resolve group-id/model-id with requiredModel', () => {
      const result = resolveModel(mockGroups, 'chat/sonnet');

      expect(result.groupId).toBe('chat');
      expect(result.group).toBeDefined();
      expect(result.requiredModel).toBe('sonnet');
      expect(result.requiredMember?.model).toBe('claude-3-5-sonnet');
    });

    it('uses a group id index for case-insensitive lookup', () => {
      const groups = new Map<string, GroupConfig>([
        [
          'Chat',
          {
            id: 'Chat',
            members: [{ id: 'fast', provider: 'openai', model: 'gpt-4o' }],
          },
        ],
      ]);
      const index = new Map([['chat', 'Chat']]);

      const result = resolveModel(groups, 'chat/fast', index);

      expect(result.groupId).toBe('Chat');
      expect(result.requiredMember?.id).toBe('fast');
    });

    it('should throw for unknown group', () => {
      expect(() => resolveModel(mockGroups, 'unknown')).toThrow("Group 'unknown' not found");
    });

    it('should throw for unknown group with model', () => {
      expect(() => resolveModel(mockGroups, 'unknown/model')).toThrow("Group 'unknown' not found");
    });

    it('should throw for ambiguous model identities within a group', () => {
      const groups = new Map<string, GroupConfig>([
        [
          'chat',
          {
            id: 'chat',
            members: [
              { provider: 'openai', model: 'gpt-4o' },
              { provider: 'azure', model: 'gpt-4o' },
            ],
          },
        ],
      ]);

      expect(() => resolveModel(groups, 'chat/gpt-4o')).toThrow('Ambiguous model');
    });
  });
});
