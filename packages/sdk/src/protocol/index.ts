export * from './language';

import type { LanguageModel } from './language';

/**
 * Any model type (union type)
 * Currently only includes LanguageModel, other model types will be added later
 */
export type AnyModel = LanguageModel;
