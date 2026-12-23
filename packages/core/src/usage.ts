import type { LanguageTokenUsage, StandardUsage, UsageField } from '@synax-ai/sdk';

const UNKNOWN_FIELD: UsageField = { value: null, source: 'unknown', confidence: 'unknown' };

function mapped(value: number | undefined): UsageField {
  if (typeof value !== 'number') return UNKNOWN_FIELD;
  return { value, source: 'provider_mapped', confidence: 'high' };
}

export function standardUsageFromLanguageUsage(usage?: LanguageTokenUsage | null): StandardUsage {
  if (!usage) return unknownStandardUsage();

  return {
    ...(typeof usage.reportedUsd === 'number' && Number.isFinite(usage.reportedUsd) && usage.reportedUsd >= 0
      ? { reportedUsd: usage.reportedUsd }
      : {}),
    inputTokens: {
      total: mapped(usage.inputTokens.total),
      noCache: mapped(usage.inputTokens.noCache),
      cacheRead: mapped(usage.inputTokens.cacheRead),
      cacheWrite: mapped(usage.inputTokens.cacheWrite),
    },
    outputTokens: {
      total: mapped(usage.outputTokens.total),
      reasoning: mapped(usage.outputTokens.reasoning),
    },
    totalTokens:
      typeof usage.inputTokens.total === 'number' && typeof usage.outputTokens.total === 'number'
        ? {
            value: usage.inputTokens.total + usage.outputTokens.total,
            source: 'derived',
            confidence: 'high',
          }
        : UNKNOWN_FIELD,
  };
}

export function unknownStandardUsage(): StandardUsage {
  return {
    inputTokens: {
      total: UNKNOWN_FIELD,
      noCache: UNKNOWN_FIELD,
      cacheRead: UNKNOWN_FIELD,
      cacheWrite: UNKNOWN_FIELD,
    },
    outputTokens: {
      total: UNKNOWN_FIELD,
      reasoning: UNKNOWN_FIELD,
    },
    totalTokens: UNKNOWN_FIELD,
  };
}
