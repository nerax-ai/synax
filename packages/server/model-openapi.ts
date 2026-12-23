// bun packages/server/model-openapi.ts > /tmp/provider-models.json
import { z } from 'zod';
import { modelPaths } from './src/provider-models';
import { modelChange, modelList } from './src/model-config';

const json = (schema: z.ZodType) => ({
  'application/json': { schema: z.toJSONSchema(schema, { target: 'openapi-3.0' }) },
});
const output = (schema: z.ZodType) => ({
  '200': { description: 'Success', content: json(z.object({ success: z.literal(true), data: schema })) },
  default: {
    description: 'Management error',
    content: json(z.object({ success: z.literal(false), error: z.string() })),
  },
});
const path = (value: string) => value.replace(':id', '{id}');
const parameters = [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }];
console.log(
  JSON.stringify(
    {
      openapi: '3.0.3',
      info: { version: '1.0.0', title: 'Synax provider model management' },
      paths: {
        [path(modelPaths.models)]: {
          get: {
            operationId: 'readProviderModels',
            parameters: [...parameters, { name: 'model', in: 'query', schema: { type: 'string' } }],
            responses: output(modelChange),
          },
          put: {
            operationId: 'saveProviderModels',
            parameters,
            requestBody: { required: true, content: json(modelChange) },
            responses: output(modelChange),
          },
        },
        [path(modelPaths.discover)]: {
          post: { operationId: 'discoverProviderModels', parameters, responses: output(modelList) },
        },
      },
    },
    null,
    2,
  ),
);
