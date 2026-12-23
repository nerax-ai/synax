import type {
  GatewayInvocationOptions,
  DispatcherContext,
  DispatchTrace,
  GatewayExecutionMetadata,
  LanguageRequest,
  LanguageResponse,
  LanguageStreamPart,
  ProtocolPassthroughResponse,
  Provider,
} from '@synax-ai/sdk';
import { DispatcherRunner } from '../dispatcher-runner';
import { rememberExecutionMetadata } from '../execution-state';
import { standardUsageFromLanguageUsage } from '../usage';

export class LanguageClient {
  constructor(private readonly dispatcherRunner: DispatcherRunner) {}

  async generate(
    request: LanguageRequest,
    options?: GatewayInvocationOptions<LanguageRequest>,
  ): Promise<LanguageResponse> {
    return this.dispatcherRunner.dispatch(
      request.model,
      'language',
      async (provider, model, preparedRequest, context) => {
        if (canUsePassthrough(provider, options, context)) {
          return this.executeGeneratePassthrough(provider, options, context);
        }
        const response = await this.executeGenerate(
          provider,
          model,
          (preparedRequest as LanguageRequest | undefined) ?? request,
          context,
        );
        if (context?.trace) {
          const calls = { count: 0, names: [] as string[] };
          for (const choice of response.choices) {
            const content = choice?.message?.content;
            if (!Array.isArray(content)) continue;
            for (const part of content) {
              if (part?.type === 'tool-call') addCall(calls, part.toolName);
            }
          }
          if (calls.count) context.trace.toolCalls = calls;
        }
        rememberExecutionMetadata(context, metadataFromResponse(response));
        return response;
      },
      request,
      options,
    );
  }

  async *stream(
    request: LanguageRequest,
    options?: GatewayInvocationOptions<LanguageRequest>,
  ): AsyncGenerator<LanguageStreamPart, void, unknown> {
    yield* this.dispatcherRunner.dispatchStream(
      request.model,
      'language',
      (provider, model, preparedRequest, context) => {
        if (canUsePassthrough(provider, options, context)) {
          return this.executeStreamPassthrough(provider, options, context);
        }
        return this.executeStream(
          provider,
          model,
          (preparedRequest as LanguageRequest | undefined) ?? request,
          context,
        );
      },
      request,
      options,
    );
  }

  private async executeGenerate(
    provider: Provider,
    model: string,
    request: LanguageRequest,
    context?: DispatcherContext,
  ): Promise<LanguageResponse> {
    if (!provider.language) throw new Error(`Provider '${provider.id}' does not support language capability`);
    if (context?.trace) context.invokedAt = Date.now();
    return provider.language.generate({ ...request, model });
  }

  private async executeGeneratePassthrough(
    provider: Provider,
    options: GatewayInvocationOptions<LanguageRequest>,
    context?: DispatcherContext,
  ): Promise<LanguageResponse> {
    if (!provider.passthrough) throw new Error(`Provider '${provider.id}' does not support protocol passthrough`);
    const startedAt = Date.now();
    if (context?.trace) context.invokedAt = Date.now();
    const response = await provider.passthrough.execute({
      protocol: options.endpointProtocol!,
      body: options.rawBody,
      headers: options.headers,
      metadata: options.metadata,
    });
    rememberExecutionMetadata(context, metadataFromPassthroughResponse(response, Date.now() - startedAt));
    return response.body as LanguageResponse;
  }

  private async *executeStream(
    provider: Provider,
    model: string,
    request: LanguageRequest,
    context?: DispatcherContext,
  ): AsyncGenerator<LanguageStreamPart, void, unknown> {
    if (!provider.language) throw new Error(`Provider '${provider.id}' does not support language capability`);
    if (context?.trace) context.invokedAt = Date.now();
    const stream = provider.language.stream({ ...request, model });
    if (!context?.trace) return yield* stream;
    const calls = { count: 0, names: [] as string[] };
    let closed = 0;
    for await (const part of stream) {
      // Commit only complete tool blocks. Deltas and tool results aren't calls.
      if (part?.type === 'tool-input-start') addCall(calls, part.toolName);
      if (part?.type === 'tool-input-end') closed++;
      if (part?.type === 'finish' && closed && closed === calls.count) context.trace.toolCalls = calls;
      yield part;
    }
  }

  private async *executeStreamPassthrough(
    provider: Provider,
    options: GatewayInvocationOptions<LanguageRequest>,
    context?: DispatcherContext,
  ): AsyncGenerator<LanguageStreamPart, void, unknown> {
    if (!provider.passthrough?.stream)
      throw new Error(`Provider '${provider.id}' does not support streaming passthrough`);
    if (context?.trace) context.invokedAt = Date.now();
    for await (const response of provider.passthrough.stream({
      protocol: options.endpointProtocol!,
      body: options.rawBody,
      headers: options.headers,
      metadata: options.metadata,
    })) {
      yield response.body as LanguageStreamPart;
    }
  }
}

function addCall(calls: NonNullable<DispatchTrace['toolCalls']>, name: string) {
  calls.count++;
  if (calls.names.length < 16 && typeof name === 'string' && /^[\p{L}\p{N}_.:-]{1,64}$/u.test(name)) {
    calls.names.push(name);
  }
}

function metadataFromResponse(response: LanguageResponse): GatewayExecutionMetadata {
  return {
    rawUsage: response.usage ?? null,
    standardUsage: standardUsageFromLanguageUsage(response.usage),
    providerMetadata: response.providerMetadata,
    finishReason: response.choices[0]?.finishReason ?? undefined,
    dataQuality: response.usage ? 'mapped' : 'unknown',
  };
}

function metadataFromPassthroughResponse(
  response: ProtocolPassthroughResponse,
  providerDurationMs: number,
): GatewayExecutionMetadata {
  return {
    ...(response.metadata ?? {}),
    providerDurationMs: response.metadata?.providerDurationMs ?? providerDurationMs,
    dataQuality: response.metadata?.dataQuality ?? (response.metadata?.standardUsage ? 'mapped' : 'unknown'),
  };
}

function canUsePassthrough(
  provider: Provider,
  options: GatewayInvocationOptions<LanguageRequest> | undefined,
  context: DispatcherContext | undefined,
): options is GatewayInvocationOptions<LanguageRequest> & {
  endpointProtocol: NonNullable<GatewayInvocationOptions<LanguageRequest>['endpointProtocol']>;
} {
  return Boolean(
    context?.executionMode === 'passthrough' &&
    options?.endpointProtocol &&
    options.rawBody !== undefined &&
    provider.passthrough &&
    providerSupportsEndpointPassthrough(provider, context),
  );
}

function providerSupportsEndpointPassthrough(provider: Provider, context: DispatcherContext): boolean {
  return Boolean(
    context.endpointProtocol &&
    provider.protocols?.protocols?.some(
      (item) =>
        item.capability === context.capability &&
        item.id === context.endpointProtocol &&
        provider.protocols?.passthrough?.[item.id],
    ),
  );
}
