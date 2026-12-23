import type {
  LanguageFileContent,
  LanguageSourceContent,
  LanguageToolApprovalRequestContent,
  LanguageToolApprovalResponseContent,
  LanguageToolResultContent,
} from './content';
import type { FinishReason } from './finish-reason';
import type { LanguageTokenUsage } from './usage';
import type { ProviderMetadata } from './types';

type ContentPartPayload<T> = T extends unknown ? Omit<T, 'type'> : never;

/** A completed stream has exactly one final `finish`, after every tool input
 * has closed and all usage frames have been merged. Missing totals are unknown,
 * not zero. An error part or EOF before finish is not a successful response. */
export type LanguageStreamPart =
  // Text blocks
  | { type: 'text-start'; id: string; providerMetadata?: ProviderMetadata }
  | { type: 'text-delta'; id: string; delta: string; providerMetadata?: ProviderMetadata }
  | { type: 'text-end'; id: string; providerMetadata?: ProviderMetadata }

  // Reasoning/thinking blocks
  | { type: 'reasoning-start'; id: string; providerMetadata?: ProviderMetadata }
  | { type: 'reasoning-delta'; id: string; delta: string; providerMetadata?: ProviderMetadata }
  | { type: 'reasoning-end'; id: string; providerMetadata?: ProviderMetadata }

  // Tool call blocks
  | {
      type: 'tool-input-start';
      id: string;
      toolName: string;
      providerExecuted?: boolean;
      dynamic?: boolean;
      providerMetadata?: ProviderMetadata;
    }
  | { type: 'tool-input-delta'; id: string; delta: string; providerMetadata?: ProviderMetadata }
  | { type: 'tool-input-end'; id: string; providerMetadata?: ProviderMetadata }

  // Inline content parts (tool-result, file, source, approval)
  | ({
      type: 'content-part';
    } & ContentPartPayload<
      | LanguageToolResultContent
      | LanguageFileContent
      | LanguageSourceContent
      | LanguageToolApprovalRequestContent
      | LanguageToolApprovalResponseContent
    >)

  // Stream lifecycle
  | { type: 'stream-start'; warnings?: string[] }
  | { type: 'response-metadata'; id: string; model: string; created: number }
  | { type: 'finish'; finishReason: FinishReason; usage: LanguageTokenUsage; providerMetadata?: ProviderMetadata }
  | { type: 'error'; error: unknown };
