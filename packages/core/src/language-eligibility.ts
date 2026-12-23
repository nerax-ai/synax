import {
  SynaxError,
  type GroupMember,
  type DispatchTrace,
  type MemberSkipReason,
  type LanguageRequest,
  type LanguageModelCapabilities,
  type LanguageModelModality,
} from '@synax-ai/sdk';
import { declaredLimits } from './model-list';

function estimateInput(request?: LanguageRequest): number {
  let bytes = 0;
  for (const message of request?.messages ?? []) {
    bytes += 12;
    for (const part of message.content ?? []) {
      if (part.type === 'text') bytes += Buffer.byteLength(part.text);
      else if (part.type !== 'file') bytes += Buffer.byteLength(JSON.stringify(part));
    }
  }
  if (request?.tools?.length) bytes += Buffer.byteLength(JSON.stringify(request.tools));
  if (request?.responseFormat?.schema) bytes += Buffer.byteLength(JSON.stringify(request.responseFormat.schema));
  return Math.ceil(bytes / 3);
}

export function skipped(trace: DispatchTrace | undefined, member: GroupMember, reason: MemberSkipReason): false {
  if (trace) {
    if (trace.skipped.length < 64)
      trace.skipped.push({ provider: member.providerId, model: member.modelId, reason, timestamp: Date.now() });
    else trace.truncated = true;
  }
  return false;
}

export function eligibleLanguageMembers(
  candidates: GroupMember[],
  request: LanguageRequest | undefined,
  stream: boolean,
  trace?: DispatchTrace,
) {
  const modalities = new Set<LanguageModelModality>();
  let tools = Boolean(request?.tools?.length || (request?.toolChoice && request.toolChoice !== 'none'));
  for (const message of request?.messages ?? []) {
    for (const part of message.content ?? []) {
      if (part.type === 'text') modalities.add('text');
      if (part.type === 'file') {
        const mediaType = part.mediaType.toLowerCase();
        const media = mediaType.split('/')[0];
        modalities.add(
          media === 'image' || media === 'audio' || media === 'video'
            ? media
            : mediaType === 'application/pdf'
              ? 'pdf'
              : 'file',
        );
      }
      if (part.type === 'tool-call' || part.type === 'tool-result') tools = true;
    }
  }
  let input: number | undefined;
  const output = request?.maxOutputTokens ?? 0;
  const eligible = candidates.filter((member) => {
    if (member.provider.decision && !member.provider.language && !member.provider.passthrough)
      return skipped(trace, member, 'language');
    const model = member.provider.models?.find((m) => m.id === member.modelId);
    const metadata = member.config?.metadata;
    // Both declarations are constraints. A partial catalogue must not erase local restrictions.
    for (const caps of [model?.capabilities, metadata?.capabilities as LanguageModelCapabilities | undefined]) {
      if (!caps) continue;
      if (stream && caps.streaming === false) return skipped(trace, member, 'streaming');
      if (tools && caps.tools === false) return skipped(trace, member, 'tools');
      if (request?.responseFormat?.type === 'json-schema' && caps.jsonSchema === false)
        return skipped(trace, member, 'structured_output');
      if (request?.reasoning?.enabled && caps.reasoning === false) return skipped(trace, member, 'reasoning');
      if (request?.temperature !== undefined && caps.temperature === false)
        return skipped(trace, member, 'temperature');
      if (caps.attachment === false && [...modalities].some((m) => m !== 'text'))
        return skipped(trace, member, 'modality');
    }
    for (const input of [model?.modalities?.input, (metadata?.modalities as { input?: unknown } | undefined)?.input]) {
      if (!Array.isArray(input) || !input.every((value) => typeof value === 'string')) continue;
      for (const modality of modalities) if (!input.includes(modality)) return skipped(trace, member, 'modality');
    }
    const limits = declaredLimits(model, member.config);
    if (!limits) return true;
    if (limits.output !== undefined && !(output <= limits.output)) return skipped(trace, member, 'output_limit');
    return (
      limits.context === undefined ||
      (input ??= estimateInput(request)) + output <= limits.context ||
      skipped(trace, member, 'context_limit')
    );
  });
  if (!eligible.length) {
    throw new SynaxError(
      'No eligible member meets the requested capabilities and token limits',
      'no_eligible_member',
      400,
    );
  }
  return eligible;
}
