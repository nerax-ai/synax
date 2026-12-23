import { DefaultDispatcher } from '@synax-ai/core';
import type { GatewayEvent, GatewayPipelineOptions, LanguageRequest, Recorder } from '@synax-ai/sdk';
import { z } from 'zod';
import { memberRevision, visibleGroups, type ObservationScope } from './diagnostics';

const key = z.string().min(1).max(512);
export const checkInput = z.strictObject({
  group: key,
  provider: key,
  model: key,
  revision: key,
  kind: z.enum(['configuration', 'connection', 'basic', 'stream', 'tools', 'structured']),
  confirmed: z.boolean(),
});
export const checkResult = z.object({
  status: z.enum([
    'configured',
    'unverified',
    'confirmation_required',
    'stale',
    'unavailable',
    'unsupported',
    'busy',
    'cooling',
    'passed',
    'invalid_response',
    'cancelled',
    'timeout',
    'network',
    'rate_limit',
    'rejected',
    'upstream',
    'failed',
  ]),
  requestId: z.string().optional(),
});
export type CheckInput = z.infer<typeof checkInput>;
export type CheckResult = z.infer<typeof checkResult>;
const schema = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
  additionalProperties: false,
};
function validObject(value: unknown) {
  try {
    return z.strictObject({ ok: z.literal(true) }).safeParse(typeof value === 'string' ? JSON.parse(value) : value)
      .success;
  } catch {
    return false;
  }
}
async function exercise(
  scope: ObservationScope,
  target: CheckInput,
  signal: AbortSignal,
  options: GatewayPipelineOptions<LanguageRequest>,
) {
  const { kind } = target;
  const input: LanguageRequest = {
    model: target.group,
    abortSignal: signal,
    maxOutputTokens: 64,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              kind === 'tools'
                ? 'Call verify with ok true.'
                : kind === 'structured'
                  ? 'Return JSON {"ok":true}.'
                  : 'Reply with OK.',
          },
        ],
      },
    ],
  };
  if (kind === 'stream') {
    let output = false,
      finish = false;
    for await (const part of scope.runtime.language.stream(input, options)) {
      if (finish || part.type === 'error' || part.type.startsWith('tool-input')) return false;
      if (part.type === 'text-delta' && part.delta.trim()) output = true;
      if (part.type === 'finish') {
        if (part.finishReason !== 'stop') return false;
        finish = true;
      }
    }
    return output && finish;
  }
  if (kind === 'tools') {
    input.tools = [{ type: 'function', name: 'verify', inputSchema: schema }];
    input.toolChoice = 'required';
  }
  if (kind === 'structured') input.responseFormat = { type: 'json-schema', name: 'verification', strict: true, schema };
  const response = await scope.runtime.language.generate(input, options);
  const choice = response.choices[0];
  if (!choice || choice.message.refusal) return false;
  const parts = choice.message.content;
  const calls = parts.filter((p) => p.type === 'tool-call');
  if (kind === 'tools') {
    const call = calls[0];
    return (
      choice.finishReason === 'tool-calls' &&
      calls.length === 1 &&
      !call.providerExecuted &&
      !!call.toolCallId &&
      call.toolName === 'verify' &&
      validObject(call.input)
    );
  }
  if (choice.finishReason !== 'stop' || calls.length) return false;
  const text = parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('')
    .trim();
  return kind === 'structured' ? validObject(text) : !!text;
}

const pending = new Map<AbortController, { scope: ObservationScope; target: CheckInput }>();
export function cancelChecks(runtime: ObservationScope['runtime'], filter?: { group?: string; provider?: string }) {
  for (const [controller, { scope, target }] of pending) {
    if (
      runtime === scope.runtime &&
      (!filter?.group || filter.group === target.group) &&
      (!filter?.provider || filter.provider === target.provider)
    )
      controller.abort();
  }
}

export async function checkMember(
  scope: ObservationScope,
  input: CheckInput,
  external?: AbortSignal,
  record?: Recorder,
  timeoutMs = 15000,
): Promise<CheckResult> {
  const target = checkInput.parse(input);
  const { group, provider, model, kind } = target;
  const { runtime } = scope;
  const visible = visibleGroups(scope).get(group);
  const matches = visible?.members.filter((m) => m.provider === provider && (m.model ?? m.default) === model);
  if (matches?.length !== 1 || !runtime.getProvider(provider)?.language) return { status: 'unavailable' };
  const current = () => memberRevision(runtime, group, provider) === target.revision;
  if (!current()) return { status: 'stale' };
  if (kind === 'configuration') return { status: 'configured' };
  if (kind === 'connection') return { status: 'unverified' };
  if (!target.confirmed) return { status: 'confirmation_required' };
  if (external?.aborted) return { status: 'cancelled' };
  const dispatcher = runtime.getDispatcher(visible?.use ?? 'default');
  if (dispatcher?.constructor !== DefaultDispatcher) return { status: 'unsupported' };
  if (
    pending.size >= 128 ||
    [...pending.values()].some(
      (v) => v.scope.runtime === runtime && v.target.provider === provider && v.target.model === model,
    )
  )
    return { status: 'busy' };
  const controller = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([controller.signal, timeout, ...(external ? [external] : [])]);
  const requestId = crypto.randomUUID();
  let reason: GatewayEvent['failureKind'],
    skip: string | undefined,
    invoked = false;
  const observe = (event: GatewayEvent) => {
    if (event.type === 'attempt:start' && !current()) controller.abort();
    if (event.type === 'attempt:end') {
      reason = event.failureKind;
      invoked = event.invokedAt !== undefined;
    }
    if (event.type === 'request:end') skip = event.trace?.skipped[0]?.reason;
  };
  const options: GatewayPipelineOptions<LanguageRequest> = {
    requestId,
    caller: scope.caller,
    validation: true,
    policies: [(_env, candidates) => ({ candidates: candidates.filter((c) => current() && c.config === matches[0]) })],
    recorders: record ? [observe, record] : [observe],
  };
  pending.set(controller, { scope, target });
  const cancelled = (): CheckResult => ({ requestId, status: timeout.aborted ? 'timeout' : 'cancelled' });
  // Return promptly even if a plugin ignores cancellation. Keep its target locked until it actually exits.
  const work = exercise(scope, target, signal, options)
    .then(
      (passed): CheckResult => ({
        requestId,
        status: !current() ? 'stale' : !invoked ? 'unsupported' : passed ? 'passed' : 'invalid_response',
      }),
      (): CheckResult => {
        if (signal.aborted) return cancelled();
        if (!current()) return { requestId, status: 'stale' };
        if (skip) return { requestId, status: skip === 'cooldown' || skip === 'probing' ? 'cooling' : 'unsupported' };
        return { requestId, status: reason && reason !== 'other' ? reason : 'failed' };
      },
    )
    .finally(() => pending.delete(controller));
  let notify: () => void;
  const abort = new Promise<CheckResult>((resolve) => {
    notify = () => resolve(cancelled());
    signal.addEventListener('abort', notify, { once: true });
  });
  try {
    return await Promise.race([work, abort]);
  } finally {
    signal.removeEventListener('abort', notify!);
  }
}
