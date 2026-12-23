import type { JsonObject } from '@nerax-ai/plugin';
import type { LanguageCapability } from './language';
import type { ProtocolPassthroughExecutor, ProviderProtocolCapabilities } from '../gateway';

export interface ProviderConfig {
  /** Unique provider instance ID */
  id: string;
  name?: string;
  /** Canonical contribution reference, e.g. '@synax-ai/provider-openai/main'. */
  use: string;
  /** Locally selected specifications. Never populated by discovery alone. */
  models?: import('../protocol').LanguageModel[];
  /** HTTP/HTTPS proxy URL, e.g. http://127.0.0.1:7890 */
  proxy?: string;
  /** Provider-specific options passed to the plugin factory */
  options?: JsonObject;
  /** Protocol and passthrough capability metadata */
  protocols?: ProviderProtocolCapabilities;
}

export interface Provider {
  readonly id: string;
  readonly name: string;
  /** Models available from this provider */
  readonly models?: import('../protocol').AnyModel[];
  /** Protocol and passthrough capability metadata */
  readonly protocols?: ProviderProtocolCapabilities;
  /** Optional raw protocol executor used only when the gateway selects same-format passthrough. */
  readonly passthrough?: ProtocolPassthroughExecutor;
  language?: LanguageCapability;
  decision?: import('../decision').DecisionProvider;
}
