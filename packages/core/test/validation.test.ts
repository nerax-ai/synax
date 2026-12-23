import { describe, it, expect } from 'bun:test';
import { Synax } from '../src/synax';
import { validateMessages, validateProviderDeclaration, ValidationError } from '../src/validation';
import type { LanguageMessage, Provider } from '@synax-ai/sdk';

describe('validateMessages', () => {
  it('should accept valid messages', () => {
    const messages: LanguageMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
    ];
    expect(() => validateMessages(messages)).not.toThrow();
  });

  it('should reject empty array', () => {
    expect(() => validateMessages([])).toThrow(ValidationError);
  });

  it('should reject invalid message structure', () => {
    expect(() => validateMessages([{ role: 'user', content: 'string' }])).toThrow();
  });

  it('should reject tool-call without tool-result', () => {
    const messages: LanguageMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'test', input: {} }],
      },
      { role: 'user', content: [{ type: 'text', text: 'Next' }] },
    ];
    expect(() => validateMessages(messages)).toThrow('must be followed by tool results');
  });

  it('should accept tool-call with tool-result', () => {
    const messages: LanguageMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'test', input: {} }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            toolName: 'test',
            output: { type: 'text', value: 'result' },
          },
        ],
      },
    ];
    expect(() => validateMessages(messages)).not.toThrow();
  });
});

describe('validateProviderDeclaration', () => {
  const provider: Provider = {
    id: 'openai',
    name: 'OpenAI',
    protocols: {
      protocols: [{ id: 'openai.chat-completions', capability: 'language' }],
      passthrough: {
        'openai.chat-completions': {
          request: true,
          response: true,
          observers: {
            timing: true,
            metadata: true,
            rawUsage: true,
            normalizedUsage: true,
            streamMilestones: true,
          },
        },
      },
      usageMappings: {
        'openai.chat-completions': {
          id: 'openai-chat-2026-06',
          fields: [
            { rawField: 'prompt_tokens', standardField: 'input.total', source: 'provider_mapped' },
            { rawField: 'completion_tokens', standardField: 'output.total', source: 'provider_mapped' },
          ],
          estimator: { id: 'tiktoken', tokenizerRevision: '2026-06' },
          disputeThreshold: 0.02,
          missingEstimatorBehavior: 'unknown',
        },
      },
      declaration: {
        pluginId: 'provider-openai',
        pluginVersion: '1.0.0',
        capabilities: ['language'],
        dataCategories: ['usage', 'timing', 'response_metadata'],
      },
    },
  };

  it('accepts valid provider protocol, passthrough and usage mapping declarations', () => {
    expect(validateProviderDeclaration(provider)).toBe(provider);
  });

  it('rejects invalid standard usage mapping fields', () => {
    const invalid: Provider = {
      ...provider,
      protocols: {
        ...provider.protocols,
        usageMappings: {
          'openai.chat-completions': {
            id: 'bad',
            fields: [{ rawField: 'prompt_tokens', standardField: 'input.cached' as any }],
          },
        },
      },
    };

    expect(() => validateProviderDeclaration(invalid)).toThrow(ValidationError);
  });

  it('rejects invalid plugin data categories', () => {
    const invalid: Provider = {
      ...provider,
      protocols: {
        ...provider.protocols,
        declaration: {
          pluginId: 'provider-openai',
          dataCategories: ['token_dump' as any],
        },
      },
    };

    expect(() => validateProviderDeclaration(invalid)).toThrow(ValidationError);
  });

  it('rejects passthrough or usage mappings for undeclared protocols', () => {
    const invalid: Provider = {
      ...provider,
      protocols: {
        ...provider.protocols,
        passthrough: {
          'anthropic.messages': { request: true, response: true },
        },
      },
    };

    expect(() => validateProviderDeclaration(invalid)).toThrow(ValidationError);
  });

  it('rejects invalid initial Synax providers before they enter runtime state', () => {
    const invalid: Provider = {
      id: 'bad',
      name: 'Bad',
      protocols: {
        protocols: [{ id: '', capability: 'language' }],
      },
    };

    expect(() => new Synax({ providers: [invalid], groups: [] })).toThrow(ValidationError);
  });

  it('rejects invalid providers added at runtime', async () => {
    const synax = new Synax({ providers: [], groups: [] });

    await expect(
      synax.addProvider({
        id: 'bad',
        name: 'Bad',
        protocols: {
          protocols: [{ id: 'openai.chat-completions', capability: 'language' }],
          usageMappings: {
            'openai.responses': {
              id: 'wrong-protocol',
              fields: [{ rawField: 'total_tokens', standardField: 'total' }],
            },
          },
        },
      }),
    ).rejects.toThrow(ValidationError);
    expect(synax.getProvider('bad')).toBeUndefined();
  });
});
