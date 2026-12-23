import { z } from 'zod';

const providerMetadataSchema = z.record(z.string(), z.unknown()).optional();
const capabilitySchema = z.enum(['language', 'decision']);
const usageValueSourceSchema = z.enum([
  'provider_exact',
  'provider_mapped',
  'derived',
  'estimated',
  'unknown',
  'disputed',
]);
const pluginDataCategorySchema = z.enum([
  'request_metadata',
  'response_metadata',
  'usage',
  'timing',
  'stream_milestones',
  'prompt_body',
  'headers',
  'secrets',
]);
const protocolIdSchema = z.string().trim().min(1, 'Protocol id is required');

// Content part schemas
const textContentSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
  cacheControl: z.object({ type: z.string().optional() }).optional(),
  providerMetadata: providerMetadataSchema,
});

const fileContentSchema = z.object({
  type: z.literal('file'),
  data: z.union([z.string(), z.instanceof(Uint8Array), z.instanceof(URL)]),
  mediaType: z.string(),
  name: z.string().optional(),
  cacheControl: z.object({ type: z.string().optional() }).optional(),
  providerMetadata: providerMetadataSchema,
});

const reasoningContentSchema = z.object({
  type: z.literal('reasoning'),
  reasoning: z.string(),
  signature: z.string().optional(),
  providerMetadata: providerMetadataSchema,
});

const toolCallContentSchema = z.object({
  type: z.literal('tool-call'),
  toolCallId: z.string(),
  toolName: z.string(),
  input: z.union([z.string(), z.unknown()]),
  providerExecuted: z.boolean().optional(),
  dynamic: z.boolean().optional(),
  providerMetadata: providerMetadataSchema,
});

const toolResultOutputSchema = z.union([
  z.object({ type: z.literal('text'), value: z.string() }),
  z.object({ type: z.literal('json'), value: z.unknown() }),
  z.object({ type: z.literal('error-text'), value: z.string() }),
  z.object({ type: z.literal('error-json'), value: z.unknown() }),
  z.object({ type: z.literal('execution-denied'), reason: z.string().optional() }),
  z.object({ type: z.literal('content'), value: z.array(z.unknown()) }),
]);

const toolResultContentSchema = z.object({
  type: z.literal('tool-result'),
  toolCallId: z.string(),
  toolName: z.string(),
  output: toolResultOutputSchema,
  isError: z.boolean().optional(),
  preliminary: z.boolean().optional(),
  dynamic: z.boolean().optional(),
  providerMetadata: providerMetadataSchema,
});

const toolApprovalRequestSchema = z.object({
  type: z.literal('tool-approval-request'),
  approvalId: z.string(),
  toolCallId: z.string(),
  providerMetadata: providerMetadataSchema,
});

const toolApprovalResponseSchema = z.object({
  type: z.literal('tool-approval-response'),
  approvalId: z.string(),
  approved: z.boolean(),
  reason: z.string().optional(),
  providerMetadata: providerMetadataSchema,
});

// Message schemas
const systemMessageSchema = z.object({
  role: z.literal('system'),
  content: z.union([z.array(textContentSchema), z.string().transform((text) => [{ type: 'text' as const, text }])]),
  providerMetadata: providerMetadataSchema,
});

const userMessageSchema = z.object({
  role: z.literal('user'),
  content: z.array(z.union([textContentSchema, fileContentSchema])),
  providerMetadata: providerMetadataSchema,
});

const assistantMessageSchema = z.object({
  role: z.literal('assistant'),
  content: z.array(
    z.union([
      textContentSchema,
      fileContentSchema,
      reasoningContentSchema,
      toolCallContentSchema,
      toolApprovalRequestSchema,
    ]),
  ),
  refusal: z.string().optional(),
  providerMetadata: providerMetadataSchema,
});

const toolMessageSchema = z.object({
  role: z.literal('tool'),
  content: z.array(z.union([toolResultContentSchema, toolApprovalResponseSchema])),
  providerMetadata: providerMetadataSchema,
});

export const messageSchema = z.union([
  systemMessageSchema,
  userMessageSchema,
  assistantMessageSchema,
  toolMessageSchema,
]);

export const messagesSchema = z.array(messageSchema).min(1);

export const protocolDescriptorSchema = z
  .object({
    id: protocolIdSchema,
    capability: capabilitySchema.optional(),
  })
  .passthrough();

export const passthroughSupportSchema = z
  .object({
    request: z.boolean().optional(),
    response: z.boolean().optional(),
    observers: z
      .object({
        status: z.boolean().optional(),
        timing: z.boolean().optional(),
        metadata: z.boolean().optional(),
        rawUsage: z.boolean().optional(),
        normalizedUsage: z.boolean().optional(),
        streamMilestones: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const usageMappingVersionSchema = z
  .object({
    id: z.string().trim().min(1, 'Usage mapping version id is required'),
    fields: z
      .array(
        z
          .object({
            rawField: z.string().trim().min(1, 'Raw usage field is required'),
            standardField: z.enum([
              'input.total',
              'input.no_cache',
              'input.cache_read',
              'input.cache_write',
              'output.total',
              'output.reasoning',
              'total',
            ]),
            source: usageValueSourceSchema.optional(),
            description: z.string().optional(),
          })
          .passthrough(),
      )
      .min(1, 'Usage mapping must declare at least one field'),
    estimator: z
      .object({
        id: z.string().trim().min(1, 'Estimator id is required'),
        tokenizerRevision: z.string().optional(),
        modelRevision: z.string().optional(),
      })
      .passthrough()
      .optional(),
    disputeThreshold: z.number().nonnegative().optional(),
    missingEstimatorBehavior: z.enum(['unknown', 'estimated', 'reject']).optional(),
  })
  .passthrough();

export const pluginDeclarationSchema = z
  .object({
    pluginId: z.string().trim().min(1, 'Plugin id cannot be empty').optional(),
    pluginVersion: z.string().trim().min(1, 'Plugin version cannot be empty').optional(),
    capabilities: z.array(capabilitySchema).optional(),
    dataCategories: z.array(pluginDataCategorySchema).optional(),
  })
  .passthrough();

export const providerProtocolCapabilitiesSchema = z
  .object({
    protocols: z.array(protocolDescriptorSchema).optional(),
    passthrough: z.record(protocolIdSchema, passthroughSupportSchema).optional(),
    usageMappings: z.record(protocolIdSchema, usageMappingVersionSchema).optional(),
    declaration: pluginDeclarationSchema.optional(),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    const declaredProtocols = new Set(value.protocols?.map((protocol) => protocol.id) ?? []);
    for (const protocol of Object.keys(value.passthrough ?? {})) {
      if (declaredProtocols.size > 0 && !declaredProtocols.has(protocol)) {
        ctx.addIssue({
          code: 'custom',
          path: ['passthrough', protocol],
          message: `Passthrough protocol "${protocol}" is not declared in protocols`,
        });
      }
    }
    for (const protocol of Object.keys(value.usageMappings ?? {})) {
      if (declaredProtocols.size > 0 && !declaredProtocols.has(protocol)) {
        ctx.addIssue({
          code: 'custom',
          path: ['usageMappings', protocol],
          message: `Usage mapping protocol "${protocol}" is not declared in protocols`,
        });
      }
    }
  });
