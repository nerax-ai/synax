import { describe, expect, test } from 'bun:test';
import {
  GatewayRejectionError,
  ProviderExecutionError,
  gatewayRejectionRetryable,
  gatewayRejectionStatusCode,
  gatewayRejectionTerminalState,
} from '../src';
import type {
  GatewayRejection,
  GatewayInvocationOptions,
  GatewayStatus,
  GatewayExecutionResult,
  GroupConfig,
  ModelCatalogEntry,
  PassthroughEvaluationInput,
  PolicyDecision,
  Provider,
  ResourceLeaseDecision,
  ResponseHookResult,
  Recorder,
  SecretRef,
  ShortCircuitResult,
  StandardUsage,
} from '../src';

describe('gateway SDK contracts', () => {
  test('isolated SDK copies recognize gateway rejections, not lookalike errors', async () => {
    const copy = await import('../src/gateway/types.ts?isolated=' + crypto.randomUUID());
    expect(copy.GatewayRejectionError).not.toBe(GatewayRejectionError);
    const rejection = { kind: 'throttle', reason: 'busy', retryAfterMs: 1200 } as const;
    expect(new GatewayRejectionError(rejection)).toBeInstanceOf(copy.GatewayRejectionError);
    expect(new copy.GatewayRejectionError(rejection)).toBeInstanceOf(GatewayRejectionError);
    expect(Object.assign(new Error(), { name: 'GatewayRejectionError', rejection })).not.toBeInstanceOf(GatewayRejectionError);
    class Subclass extends GatewayRejectionError {}
    expect(new GatewayRejectionError(rejection)).not.toBeInstanceOf(Subclass);
  });

  test('exports group member identity and gateway catalog types', () => {
    const group: GroupConfig = {
      id: 'coding',
      members: [
        {
          id: 'sonnet',
          alias: 'claude-sonnet',
          provider: 'anthropic',
          model: 'claude-3-5-sonnet',
        },
      ],
    };

    const entry: ModelCatalogEntry = {
      id: 'coding/sonnet',
      name: 'claude-sonnet',
      kind: 'model',
      groupId: group.id,
      modelId: 'sonnet',
      providerId: 'anthropic',
      health: 'unknown',
      available: true,
    };

    expect(group.members[0].id).toBe('sonnet');
    expect(entry.id).toBe('coding/sonnet');
  });

  test('exports protocol and passthrough capability metadata', () => {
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
          'openai.chat-completions@2026-06': {
            id: 'openai.chat-completions@2026-06',
            fields: [{ rawField: 'prompt_tokens', standardField: 'input.total', source: 'provider_mapped' }],
            estimator: { id: 'tiktoken', tokenizerRevision: '2026-06' },
            disputeThreshold: 0.05,
            missingEstimatorBehavior: 'unknown',
          },
        },
        declaration: {
          pluginId: 'provider-openai',
          pluginVersion: '1.0.0',
          dataCategories: ['usage', 'timing'],
        },
      },
    };

    const evaluation: PassthroughEvaluationInput = {
      configuredMode: 'auto',
      endpointProtocol: 'openai.chat-completions',
      providerProtocol: 'openai.chat-completions',
      providerSupportsPassthrough: provider.protocols?.passthrough?.['openai.chat-completions'],
    };

    expect(evaluation.configuredMode).toBe('auto');
    expect(evaluation.providerSupportsPassthrough?.request).toBe(true);
    expect(provider.protocols?.usageMappings?.['openai.chat-completions@2026-06'].fields[0].standardField).toBe(
      'input.total',
    );
  });

  test('exports lifecycle status and recorder event contracts', async () => {
    const events: string[] = [];
    const recorder: Recorder = (event) => {
      events.push(event.type);
    };
    const status: GatewayStatus = {
      id: 'runtime',
      kind: 'runtime',
      lifecycle: 'running',
      operation: 'idle',
      health: 'healthy',
      config: 'current',
      display: 'running',
      updatedAt: Date.now(),
    };

    await recorder({ type: 'status', timestamp: Date.now(), statusSnapshot: status });

    expect(events).toEqual(['status']);
    expect(status.lifecycle).toBe('running');
  });

  test('exports standardized usage provenance and disputed metadata', () => {
    const usage: StandardUsage = {
      inputTokens: {
        total: { value: 20, source: 'provider_mapped', confidence: 'high', mappingVersion: 'openai@1' },
        cacheWrite: { value: null, source: 'unknown', confidence: 'unknown' },
      },
      totalTokens: {
        value: 42,
        source: 'disputed',
        confidence: 'low',
        disputed: { providerValue: 40, estimatorValue: 42, threshold: 0.01, reason: 'estimator mismatch' },
      },
    };

    expect(usage.inputTokens?.total?.mappingVersion).toBe('openai@1');
    expect(usage.totalTokens?.disputed?.providerValue).toBe(40);
  });

  test('exports execution metadata and secret reference contracts', () => {
    const secret: SecretRef = { source: 'env', name: 'OPENAI_API_KEY' };
    const result: GatewayExecutionResult<{ ok: true }> = {
      gatewayExecutionResult: true,
      value: { ok: true },
      metadata: { dataQuality: 'mapped', finishReason: 'stop' },
    };
    const error = new ProviderExecutionError('failed after usage', {
      metadata: { rawUsage: null, dataQuality: 'unknown', partial: true },
      category: 'provider_error',
    });

    expect(secret.source).toBe('env');
    expect(result.metadata?.finishReason).toBe('stop');
    expect(error.metadata?.partial).toBe(true);
  });

  test('exports structured control-plane contracts', () => {
    const throttle: PolicyDecision = {
      rejection: {
        kind: 'throttle',
        policyId: 'rpm',
        reason: 'minute limit exceeded',
        scope: 'caller:user-1',
        retryAfterMs: 1_000,
        limit: 60,
        used: 60,
        remaining: 0,
      },
    };
    const legacyFilter: PolicyDecision = {
      candidates: [],
      annotations: { reason: 'filtered by health' },
    };
    const rejection: GatewayRejection = {
      kind: 'quota_exceeded',
      reason: '5h quota exceeded',
      resetAt: 1_700_000_000,
      limits: [{ window: '5h', limit: 10_000, used: 10_000, remaining: 0 }],
    };
    const lease: ResourceLeaseDecision = {
      kind: 'reject',
      rejection: { kind: 'capacity_exceeded', reason: 'attempt slots full' },
    };
    const hookResult: ResponseHookResult<{ ok: boolean }> = {
      value: { ok: false },
      mode: 'mutator',
      passthroughDowngrade: true,
    };
    const shortCircuit: ShortCircuitResult<{ cached: true }> = {
      value: { cached: true },
      source: 'cache',
      metadata: { dataQuality: 'exact' },
    };
    const invocation: GatewayInvocationOptions<{ prompt: string }> = {
      requestId: 'req-1',
      caller: { source: 'application_authenticated', id: 'user-1' },
      policies: [() => ({})],
      resourceLeases: [() => ({ kind: 'allow' })],
      responseHooks: [() => ({ mode: 'observer' })],
    };

    expect(throttle.rejection?.kind).toBe('throttle');
    expect(legacyFilter.annotations?.reason).toBe('filtered by health');
    expect(rejection.limits?.[0].window).toBe('5h');
    expect(lease.rejection?.kind).toBe('capacity_exceeded');
    expect(hookResult.passthroughDowngrade).toBe(true);
    expect(shortCircuit.source).toBe('cache');
    expect(invocation.caller?.source).toBe('application_authenticated');
  });

  test('exports standard gateway rejection semantics for endpoints', () => {
    const rejection: GatewayRejection = {
      kind: 'throttle',
      reason: 'minute limit exceeded',
      retryAfterMs: 1_000,
    };

    expect(gatewayRejectionStatusCode('deny')).toBe(403);
    expect(gatewayRejectionStatusCode('throttle')).toBe(429);
    expect(gatewayRejectionStatusCode('quota_exceeded')).toBe(429);
    expect(gatewayRejectionStatusCode('capacity_exceeded')).toBe(503);
    expect(gatewayRejectionRetryable('deny')).toBe(false);
    expect(gatewayRejectionRetryable('quota_exceeded')).toBe(false);
    expect(gatewayRejectionRetryable('throttle')).toBe(true);
    expect(gatewayRejectionRetryable('capacity_exceeded')).toBe(true);
    expect(gatewayRejectionTerminalState(rejection)).toBe('rejected');
  });
});
