import { checkInput, checkResult } from '../packages/server/src/checks';
import { costQuery, costsSchema } from '../packages/server/src/costs';
// Generate only Synax's observation contract, directly from the runtime validators.
import { diagnosticQuery, diagnosticsSchema } from '../packages/server/src/diagnostics';
import { gatewayPaths } from '../packages/server/src/managed-http';

function schema(
  value:
    | typeof checkInput
    | typeof checkResult
    | typeof diagnosticsSchema
    | typeof diagnosticQuery
    | typeof costQuery
    | typeof costsSchema,
) {
  const { $schema, ...shape } = value.toJSONSchema();
  return shape;
}
function operation(
  operationId: string,
  query: typeof diagnosticQuery | typeof costQuery | null,
  response: typeof diagnosticsSchema | typeof costsSchema | typeof checkResult,
  managed = false,
) {
  const data = schema(response);
  return {
    [query ? 'get' : 'post']: {
      operationId,
      ...(query
        ? {
            parameters: Object.entries(schema(query).properties ?? {}).map(([name, property]) => ({
              name,
              in: 'query',
              schema: property,
            })),
          }
        : { requestBody: { required: true, content: { 'application/json': { schema: schema(checkInput) } } } }),
      security: managed ? [query ? { admin: [] } : { admin: [], inference: [] }] : [{}, { admin: [] }],
      responses: {
        200: {
          description: query
            ? 'Current process; no upstream probe'
            : 'Fixed single-target check. Confirmed inference may incur costs.',
          content: {
            'application/json': {
              schema: managed
                ? data
                : {
                    type: 'object',
                    required: ['success', 'data'],
                    properties: { success: { const: true, type: 'boolean' }, data },
                  },
            },
          },
        },
        400: { description: 'Invalid query' },
        403: { description: 'Management access required' },
        ...(managed
          ? { 404: { description: 'Unsupported gateway' }, 503: { description: 'Gateway unavailable' } }
          : {}),
      },
    },
  };
}
console.log(
  JSON.stringify(
    {
      openapi: '3.1.0',
      info: { title: 'Synax gateway observations', version: '1.0.0' },
      components: {
        securitySchemes: {
          inference: {
            type: 'apiKey',
            in: 'header',
            name: 'x-synax-inference',
            description: 'Bearer inference credential required for active tests; omit for local checks.',
          },
          admin: {
            type: 'http',
            scheme: 'bearer',
            description: 'Administrative token. Local operations may instead be authorized by loopback transport.',
          },
        },
      },
      paths: {
        '/api/checks': operation('checkMember', null, checkResult),
        [gatewayPaths.checks]: operation('managedCheck', null, checkResult, true),
        '/api/costs': operation('getCosts', costQuery, costsSchema),
        [gatewayPaths.costs]: operation('managedCosts', costQuery, costsSchema, true),
        '/api/diagnostics': operation('getDiagnostics', diagnosticQuery, diagnosticsSchema),
        [gatewayPaths.diagnostics]: operation('managedDiagnostics', diagnosticQuery, diagnosticsSchema, true),
      },
    },
    null,
    2,
  ),
);
