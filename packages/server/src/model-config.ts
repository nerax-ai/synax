import { z } from 'zod';
import type { GroupConfig, LanguageModel } from '@synax-ai/sdk';

const label = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1f\x7f]+$/)
  .refine((x) => x === x.trim());
const count = z.number().int().positive().optional();
const flag = z.boolean().optional();
const price = z.number().nonnegative();
const modes = z
  .array(z.enum(['text', 'image', 'audio', 'video', 'pdf', 'file']))
  .min(1)
  .max(6)
  .refine((x) => new Set(x).size === x.length);
export const modelSchema = z
  .strictObject({
    id: label,
    name: label,
    type: z.literal('language').optional(),
    ownedBy: label.optional(),
    family: label.optional(),
    limits: z
      .strictObject({ context: count, output: count })
      .refine((l) => !!(l.context || l.output) && (!l.context || !l.output || l.context >= l.output))
      .optional(),
    capabilities: z
      .strictObject({
        tools: flag,
        streaming: flag,
        reasoning: flag,
        jsonSchema: flag,
        attachment: flag,
        temperature: flag,
      })
      .optional(),
    modalities: z
      .strictObject({ input: modes.optional(), output: modes.optional() })
      .refine((m) => !!(m.input || m.output))
      .optional(),
    cost: z
      .strictObject({ input: price, output: price, cacheRead: price.optional(), cacheWrite: price.optional() })
      .optional(),
  })
  .refine((m) => m.capabilities?.attachment !== false || !m.modalities?.input?.some((mode) => mode !== 'text'));
export const modelList = z
  .array(modelSchema)
  .max(2000)
  .refine((xs) => new Set(xs.map((x) => x.id)).size === xs.length);
export const modelChange = z.strictObject({ revision: z.string().length(64), models: modelList });
export function removesReference(id: string, previous: LanguageModel[], next: LanguageModel[], groups: GroupConfig[]) {
  const removed = new Set(previous.map((m) => m.id));
  for (const model of next) removed.delete(model.id);
  return groups.some((g) => g.members.some((m) => m.provider === id && removed.has(m.model ?? m.default ?? '')));
}
