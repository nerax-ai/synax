import { describe, expect, test } from 'bun:test';
import { evaluatePassthrough } from '../src/passthrough';
import { Synax } from '../src/synax';
import type { GatewayEvent, LanguageResponse, PassthroughSupport, Provider } from '@synax-ai/sdk';

const support: PassthroughSupport = {
  request: true,
  response: true,
  observers: {
    timing: true,
    metadata: true,
    rawUsage: true,
    normalizedUsage: true,
    streamMilestones: true,
  },
};

describe('evaluatePassthrough', () => {
  test('defaults to normalized when passthrough is never', () => {
    expect(
      evaluatePassthrough({
        endpointProtocol: 'openai.chat-completions',
        providerProtocol: 'openai.chat-completions',
        providerSupportsPassthrough: support,
      }).decision,
    ).toBe('normalized');
  });

  test('uses passthrough for compatible auto mode', () => {
    expect(
      evaluatePassthrough({
        configuredMode: 'auto',
        endpointProtocol: 'openai.chat-completions',
        providerProtocol: 'openai.chat-completions',
        providerSupportsPassthrough: support,
      }).decision,
    ).toBe('passthrough');
  });

  test('auto downgrades when semantics are mutated', () => {
    const result = evaluatePassthrough({
      configuredMode: 'auto',
      endpointProtocol: 'openai.chat-completions',
      providerProtocol: 'openai.chat-completions',
      providerSupportsPassthrough: support,
      semanticMutation: true,
    });

    expect(result.decision).toBe('normalized');
    expect(result.reason).toContain('mutated');
  });

  test('require fails when observer hooks are missing', () => {
    const result = evaluatePassthrough({
      configuredMode: 'require',
      endpointProtocol: 'openai.chat-completions',
      providerProtocol: 'openai.chat-completions',
      providerSupportsPassthrough: { request: true, response: true },
    });

    expect(result.decision).toBe('failed');
    expect(result.reason).toContain('observer');
  });
});

describe('language passthrough execution', () => {
  test('uses provider raw protocol executor while preserving gateway events', async () => {
    const events: GatewayEvent[] = [];
    let normalizedCalled = false;
    let passthroughCalled = false;
    const response = languageResponse('raw');
    const provider: Provider = {
      id: 'openai',
      name: 'OpenAI',
      protocols: {
        protocols: [{ id: 'openai.chat-completions', capability: 'language' }],
        passthrough: { 'openai.chat-completions': support },
      },
      passthrough: {
        execute: async (request) => {
          passthroughCalled = true;
          expect(request.body).toEqual({ raw: true });
          return {
            protocol: request.protocol,
            body: response,
            metadata: {
              rawUsage: null,
              standardUsage: { totalTokens: { value: 11, source: 'provider_exact', confidence: 'exact' } },
              dataQuality: 'exact',
            },
          };
        },
      },
      language: {
        generate: async () => {
          normalizedCalled = true;
          return languageResponse('normalized');
        },
        stream: async function* () {},
        models: async () => [],
      },
    };
    const synax = new Synax({
      providers: [provider],
      groups: [{ id: 'coding', members: [{ provider: 'openai', model: 'gpt-4.1' }] }],
      recorders: [(event) => events.push(event)],
    });

    const result = await synax.language.generate(
      { model: 'coding', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      {
        endpointProtocol: 'openai.chat-completions',
        passthroughMode: 'auto',
        rawBody: { raw: true },
      },
    );

    expect(result).toBe(response);
    expect(passthroughCalled).toBe(true);
    expect(normalizedCalled).toBe(false);
    expect(events.find((event) => event.type === 'attempt:end')?.executionMode).toBe('passthrough');
    expect(events.find((event) => event.type === 'attempt:end')?.standardUsage?.totalTokens?.value).toBe(11);
  });

  test('matches passthrough by endpoint protocol when provider declares multiple language protocols', async () => {
    let rawProtocol: string | undefined;
    let normalizedCalled = false;
    const provider: Provider = {
      id: 'multi',
      name: 'Multi',
      protocols: {
        protocols: [
          { id: 'openai.chat-completions', capability: 'language' },
          { id: 'anthropic.messages', capability: 'language' },
        ],
        passthrough: { 'anthropic.messages': support },
      },
      passthrough: {
        execute: async (request) => {
          rawProtocol = request.protocol;
          return { protocol: request.protocol, body: languageResponse('raw-anthropic') };
        },
      },
      language: {
        generate: async () => {
          normalizedCalled = true;
          return languageResponse('normalized');
        },
        stream: async function* () {},
        models: async () => [],
      },
    };
    const synax = new Synax({
      providers: [provider],
      groups: [{ id: 'coding', members: [{ provider: 'multi', model: 'claude-sonnet' }] }],
    });

    const result = await synax.language.generate(
      { model: 'coding', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      {
        endpointProtocol: 'anthropic.messages',
        passthroughMode: 'auto',
        rawBody: { raw: true },
      },
    );

    expect(result.choices[0]?.message.content).toEqual([{ type: 'text', text: 'raw-anthropic' }]);
    expect(rawProtocol).toBe('anthropic.messages');
    expect(normalizedCalled).toBe(false);
  });

  test('uses provider raw stream executor while preserving telemetry', async () => {
    const events: GatewayEvent[] = [];
    let normalizedCalled = false;
    let passthroughCalled = false;
    const provider: Provider = {
      id: 'openai',
      name: 'OpenAI',
      protocols: {
        protocols: [{ id: 'openai.chat-completions', capability: 'language' }],
        passthrough: { 'openai.chat-completions': support },
      },
      passthrough: {
        execute: async () => ({ protocol: 'openai.chat-completions', body: languageResponse('raw') }),
        stream: async function* () {
          passthroughCalled = true;
          yield { protocol: 'openai.chat-completions', body: { type: 'text-delta', id: '1', delta: 'raw' } };
          yield {
            protocol: 'openai.chat-completions',
            body: {
              type: 'finish',
              finishReason: 'stop',
              usage: {
                inputTokens: { total: 2, noCache: 2, cacheRead: undefined, cacheWrite: undefined },
                outputTokens: { total: 3, reasoning: undefined },
              },
            },
          };
        },
      },
      language: {
        generate: async () => languageResponse('normalized'),
        stream: async function* () {
          normalizedCalled = true;
        },
        models: async () => [],
      },
    };
    const synax = new Synax({
      providers: [provider],
      groups: [{ id: 'coding', members: [{ provider: 'openai', model: 'gpt-4.1' }] }],
      recorders: [(event) => events.push(event)],
    });

    const chunks: any[] = [];
    for await (const chunk of synax.language.stream(
      { model: 'coding', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      {
        endpointProtocol: 'openai.chat-completions',
        passthroughMode: 'auto',
        rawBody: { raw: true },
      },
    )) {
      chunks.push(chunk);
    }

    expect(passthroughCalled).toBe(true);
    expect(normalizedCalled).toBe(false);
    expect(chunks.map((chunk) => chunk.type)).toEqual(['text-delta', 'finish']);
    expect(events.some((event) => event.type === 'stream:milestone')).toBe(true);
    expect(events.find((event) => event.type === 'attempt:end')?.executionMode).toBe('passthrough');
    expect(events.find((event) => event.type === 'attempt:end')?.standardUsage?.totalTokens?.value).toBe(5);
    expect(events.find((event) => event.type === 'request:end')?.firstTokenMs).toEqual(expect.any(Number));
  });

  test('downgrades to normalized execution when an enhancer mutates request semantics', async () => {
    let normalizedCalled = false;
    let passthroughCalled = false;
    const provider: Provider = {
      id: 'openai',
      name: 'OpenAI',
      protocols: {
        protocols: [{ id: 'openai.chat-completions', capability: 'language' }],
        passthrough: { 'openai.chat-completions': support },
      },
      passthrough: {
        execute: async () => {
          passthroughCalled = true;
          return { protocol: 'openai.chat-completions', body: languageResponse('raw') };
        },
      },
      language: {
        generate: async () => {
          normalizedCalled = true;
          return languageResponse('normalized');
        },
        stream: async function* () {},
        models: async () => [],
      },
    };
    const synax = new Synax({
      providers: [provider],
      groups: [{ id: 'coding', members: [{ provider: 'openai', model: 'gpt-4.1' }] }],
      enhancers: [() => ({ semanticMutation: true })],
    });

    const result = await synax.language.generate(
      { model: 'coding', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      {
        endpointProtocol: 'openai.chat-completions',
        passthroughMode: 'auto',
        rawBody: { raw: true },
      },
    );

    expect(result.choices[0]?.message.content).toEqual([{ type: 'text', text: 'normalized' }]);
    expect(normalizedCalled).toBe(true);
    expect(passthroughCalled).toBe(false);
  });

  test('require passthrough filters incompatible candidates before dispatch', async () => {
    let incompatibleCalled = false;
    let passthroughCalled = false;
    const incompatible: Provider = {
      id: 'plain',
      name: 'Plain',
      language: {
        generate: async () => {
          incompatibleCalled = true;
          return languageResponse('plain');
        },
        stream: async function* () {},
        models: async () => [],
      },
    };
    const compatible: Provider = {
      id: 'openai',
      name: 'OpenAI',
      protocols: {
        protocols: [{ id: 'openai.chat-completions', capability: 'language' }],
        passthrough: { 'openai.chat-completions': support },
      },
      passthrough: {
        execute: async () => {
          passthroughCalled = true;
          return { protocol: 'openai.chat-completions', body: languageResponse('raw') };
        },
      },
      language: {
        generate: async () => languageResponse('normalized'),
        stream: async function* () {},
        models: async () => [],
      },
    };
    const synax = new Synax({
      providers: [incompatible, compatible],
      groups: [
        {
          id: 'coding',
          members: [
            { provider: 'plain', model: 'plain-model' },
            { provider: 'openai', model: 'gpt-4.1' },
          ],
        },
      ],
    });

    const result = await synax.language.generate(
      { model: 'coding', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      {
        endpointProtocol: 'openai.chat-completions',
        passthroughMode: 'require',
        rawBody: { raw: true },
      },
    );

    expect(result.choices[0]?.message.content).toEqual([{ type: 'text', text: 'raw' }]);
    expect(incompatibleCalled).toBe(false);
    expect(passthroughCalled).toBe(true);
  });

  test('request replacement disables passthrough even without an explicit semanticMutation flag', async () => {
    let normalizedRequestText: string | undefined;
    let passthroughCalled = false;
    const provider: Provider = {
      id: 'openai',
      name: 'OpenAI',
      protocols: {
        protocols: [{ id: 'openai.chat-completions', capability: 'language' }],
        passthrough: { 'openai.chat-completions': support },
      },
      passthrough: {
        execute: async () => {
          passthroughCalled = true;
          return { protocol: 'openai.chat-completions', body: languageResponse('raw') };
        },
      },
      language: {
        generate: async (request) => {
          const first = request.messages[0]?.content[0];
          normalizedRequestText = first?.type === 'text' ? first.text : undefined;
          return languageResponse('normalized');
        },
        stream: async function* () {},
        models: async () => [],
      },
    };
    const synax = new Synax({
      providers: [provider],
      groups: [{ id: 'coding', members: [{ provider: 'openai', model: 'gpt-4.1' }] }],
      enhancers: [
        (envelope) => ({
          request: {
            ...(envelope.request as any),
            messages: [{ role: 'user', content: [{ type: 'text', text: 'sanitized' }] }],
          },
        }),
      ],
    });

    await synax.language.generate(
      { model: 'coding', messages: [{ role: 'user', content: [{ type: 'text', text: 'secret' }] }] },
      {
        endpointProtocol: 'openai.chat-completions',
        passthroughMode: 'auto',
        rawBody: { messages: [{ role: 'user', content: 'secret' }] },
      },
    );

    expect(passthroughCalled).toBe(false);
    expect(normalizedRequestText).toBe('sanitized');
  });
});

function languageResponse(text: string): LanguageResponse {
  return {
    id: `resp-${text}`,
    created: 0,
    model: 'gpt-4.1',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        finishReason: 'stop',
      },
    ],
  };
}
