import type { PassthroughEvaluation, PassthroughEvaluationInput, PassthroughMode } from '@synax-ai/sdk';

export function evaluatePassthrough(input: PassthroughEvaluationInput): PassthroughEvaluation {
  const configuredMode: PassthroughMode = input.configuredMode ?? 'never';

  if (configuredMode === 'never') {
    return { configuredMode, decision: 'normalized', executionMode: 'normalized', reason: 'passthrough disabled' };
  }

  const blocker = getPassthroughBlocker(input);
  if (!blocker) {
    return { configuredMode, decision: 'passthrough', executionMode: 'passthrough' };
  }

  if (configuredMode === 'require') {
    return { configuredMode, decision: 'failed', executionMode: 'normalized', reason: blocker };
  }

  return { configuredMode, decision: 'normalized', executionMode: 'normalized', reason: blocker };
}

function getPassthroughBlocker(input: PassthroughEvaluationInput): string | null {
  if (!input.endpointProtocol) return 'endpoint protocol missing';
  if (!input.providerProtocol) return 'provider protocol missing';
  if (input.endpointProtocol !== input.providerProtocol) return 'protocol mismatch';
  if (input.semanticMutation) return 'request semantics mutated';
  if (!input.providerSupportsPassthrough?.request || !input.providerSupportsPassthrough?.response) {
    return 'provider passthrough unsupported';
  }

  const observers = input.providerSupportsPassthrough.observers;
  if (!observers?.timing || !observers.metadata || !observers.rawUsage || !observers.streamMilestones) {
    return 'passthrough observer hooks incomplete';
  }

  return null;
}
