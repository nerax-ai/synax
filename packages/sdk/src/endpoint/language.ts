import type { LanguageRequest, LanguageResponse, LanguageStreamPart } from '../protocol';
import type { GatewayInvocationOptions } from '../gateway';

export interface EndpointLanguageClient {
  generate(request: LanguageRequest, options?: GatewayInvocationOptions<LanguageRequest>): Promise<LanguageResponse>;
  stream(
    request: LanguageRequest,
    options?: GatewayInvocationOptions<LanguageRequest>,
  ): AsyncGenerator<LanguageStreamPart, void, unknown>;
}
