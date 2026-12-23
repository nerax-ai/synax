import type { JsonValue } from '@nerax-ai/plugin';

/** Candidates are already authorized by the caller; a model decision never grants permission. */
export interface FiniteDecisionRequest<Choice extends string = string> {
  question: string;
  state: JsonValue;
  candidates: readonly { id: Choice; description: string }[];
  signal?: AbortSignal;
  timeoutMs?: number;
  minimumConfidence?: number;
}

export type FiniteDecisionResult<Choice extends string = string> =
  | { status: 'selected'; choice: Choice; confidence: number; probabilities: Partial<Record<Choice, number>>;
      model: string; usage?: { inputTokens: number; outputTokens: number } }
  | { status: 'unavailable'; reason: 'disabled' | 'timeout' | 'cancelled' | 'low_confidence' | 'invalid_result' | 'provider_error' };

/** Optional and separate from LanguageClient. Hosts own fallback policy and final authorization. */
export interface FiniteDecisionClient {
  decide<Choice extends string>(request: FiniteDecisionRequest<Choice>): Promise<FiniteDecisionResult<Choice>>;
}

export type DecisionQuestion =
  | { type: 'boolean'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Readonly<Record<string, string>> }
  | { type: 'score'; instructions: string; criteria: readonly string[] };

export type DecisionAnswer = {
  probabilities: Readonly<Record<string, number>>;
  /** Backend-specific calibration, never synthesized from a different backend's metric. */
  answerConfidence?: number;
} & (
  | { type: 'boolean'; value: boolean; confidence?: number }
  | { type: 'choice'; value: string; confidence: number }
  | { type: 'score'; value: number; confidence: number }
);

export interface DecisionInput {
  model: string;
  state: JsonValue;
  questions: Readonly<Record<string, DecisionQuestion>>;
  signal?: AbortSignal;
}
export type DecisionFailure = {
  status: 'unavailable';
  reason: 'service_unavailable' | 'provider_error' | 'invalid_result' | 'low_confidence' | 'timeout' | 'cancelled';
};
export type DecisionResponse = {
  status: 'answered';
  model: string;
  answers: Readonly<Record<string, DecisionAnswer>>;
  usage?: { inputTokens: number; outputTokens: number };
};
/** Only service_unavailable permits trying another authorized member. */
export interface DecisionProvider {
  askBatch(input: DecisionInput): Promise<DecisionResponse | DecisionFailure>;
}
export interface DecisionRequest extends DecisionInput {
  /** Host-approved additional provider instance IDs for this request only. */
  allowedFallbacks?: readonly string[];
  timeoutMs?: number;
  minimumConfidence?: number;
}
export type DecisionResult = (DecisionResponse & { provider: string }) | DecisionFailure;
export type SingleDecision<K extends DecisionQuestion['type']> = Omit<DecisionRequest, 'questions'> &
  Omit<Extract<DecisionQuestion, { type: K }>, 'type'>;

/** Single-question methods use the stable answer key "answer". */
export interface DecisionCapability {
  askBatch(request: DecisionRequest): Promise<DecisionResult>;
  askBoolean(request: SingleDecision<'boolean'>): Promise<DecisionResult>;
  askChoice(request: SingleDecision<'choice'>): Promise<DecisionResult>;
  askScore(request: SingleDecision<'score'>): Promise<DecisionResult>;
}
