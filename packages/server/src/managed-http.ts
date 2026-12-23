import { checkInput, checkResult } from './checks';
import { costQuery, costsSchema } from './costs';
import { diagnosticQuery, diagnosticsSchema } from './diagnostics';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { LanguageRequest, LanguageStreamPart } from '@synax-ai/sdk';
import type { RequiredCapability, ModelGateway, GatewayChange } from './managed';
import { gatewayViewSchema } from './managed';

const base = '/v1/managed';
export const gatewayPaths = {
  checks: base + '/checks',
  costs: base + '/costs',
  diagnostics: base + '/diagnostics',
  models: base + '/models',
  stream: base + '/stream',
} as const;
export interface GatewayTokens {
  admin: string;
  inference: string;
}
type RequestGateway = (path: string, init: RequestInit) => Promise<Response>;
const sha = (value: string) => createHash('sha256').update(value).digest();
function check(tokens: GatewayTokens) {
  if (tokens.admin === tokens.inference || [tokens.admin, tokens.inference].some((v) => !/^[!-~]{32,512}$/.test(v)))
    throw Error('invalid_gateway_tokens');
}
async function* read(body: ReadableStream<Uint8Array>, max: number) {
  const reader = body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      bytes += result.value.byteLength;
      if (bytes > max) throw Error('gateway_payload_limit');
      yield result.value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function readBoundedJson(req: Request | Response, max: number) {
  if (!req.body) throw Error('invalid_gateway_request');
  const blocks = [];
  for await (const value of read(req.body, max)) blocks.push(value);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(blocks)));
}
const publicErrors: ReadonlySet<string> = new Set([
  'duplicate_member',
  'gateway_conflict',
  'unknown_provider',
  'unknown_group',
  'new_key_required',
  'provider_in_use',
  'model_in_use',
]);
function reject(code: string, status: number) {
  return Response.json({ code }, { status, headers: { 'cache-control': 'no-store' } });
}
export function gatewayHandler(gateway: ModelGateway, tokens: GatewayTokens) {
  check(tokens);
  const admin = sha('Bearer ' + tokens.admin),
    inference = sha('Bearer ' + tokens.inference);
  return async (request: Request) => {
    const { pathname } = new URL(request.url);
    const models = pathname === gatewayPaths.models;
    const diagnostics = pathname === gatewayPaths.diagnostics;
    const costs = pathname === gatewayPaths.costs;
    const checks = pathname === gatewayPaths.checks;
    if (!checks && !costs && !diagnostics && !models && pathname !== gatewayPaths.stream)
      return reject('not_found', 404);
    const auth = request.headers.get('authorization');
    if (!auth || auth.length > 520 || !timingSafeEqual(sha(auth), pathname !== gatewayPaths.stream ? admin : inference))
      return reject('forbidden', 403);
    if (checks) {
      if (!gateway.check) return reject('not_found', 404);
      if (request.method !== 'POST') return reject('method_not_allowed', 405);
      const input = checkInput.safeParse(await readBoundedJson(request, 8192).catch(() => null));
      if (!input.success) return reject('invalid_gateway_request', 400);
      if (input.data.kind !== 'configuration' && input.data.kind !== 'connection') {
        const proof = request.headers.get('x-synax-inference');
        if (!proof || proof.length > 520 || !timingSafeEqual(sha(proof), inference)) return reject('forbidden', 403);
      }
      try {
        return Response.json(checkResult.parse(await gateway.check(input.data, request.signal)), {
          headers: { 'cache-control': 'no-store' },
        });
      } catch {
        return reject('gateway_unavailable', 503);
      }
    }
    if (diagnostics || costs) {
      if (request.method !== 'GET') return reject('method_not_allowed', 405);
      const params = Object.fromEntries(new URL(request.url).searchParams);
      const reply = (data: unknown) => Response.json(data, { headers: { 'cache-control': 'no-store' } });
      try {
        if (costs && gateway.costs) {
          const query = costQuery.safeParse(params);
          if (!query.success) return reject('invalid_gateway_request', 400);
          return reply(costsSchema.parse(await gateway.costs(query.data)));
        }
        if (diagnostics && gateway.diagnostics) {
          const query = diagnosticQuery.safeParse(params);
          if (!query.success) return reject('invalid_gateway_request', 400);
          return reply(diagnosticsSchema.parse(await gateway.diagnostics(query.data)));
        }
        return reject('not_found', 404);
      } catch {
        return reject('gateway_unavailable', 503);
      }
    }
    if (models) {
      try {
        if (request.method === 'GET')
          return Response.json(await gateway.snapshot(), { headers: { 'cache-control': 'no-store' } });
        if (request.method !== 'POST') return reject('method_not_allowed', 405);
        return Response.json(await gateway.change(await readBoundedJson(request, 64_000)), {
          headers: { 'cache-control': 'no-store' },
        });
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (publicErrors.has(code))
          return reject(code, code === 'gateway_conflict' || code === 'provider_in_use' ? 409 : 422);
        if (code === 'gateway_write_failed' || code === 'gateway_closed') return reject('gateway_unavailable', 503);
        return reject('invalid_gateway_request', 422);
      }
    }
    if (request.method !== 'POST') return reject('method_not_allowed', 405);
    let required: RequiredCapability[] | undefined;
    let ref: string, input: LanguageRequest;
    try {
      const body = await readBoundedJson(request, 2_000_000);
      if (typeof body.ref !== 'string' || typeof body.input?.model !== 'string' || !Array.isArray(body.input.messages))
        throw Error();
      if (
        body.required !== undefined &&
        (!Array.isArray(body.required) ||
          body.required.length > 3 ||
          body.required.some((v: unknown) => v !== 'tools' && v !== 'vision' && v !== 'structured-output'))
      )
        throw Error();
      required = body.required;
      ref = body.ref;
      input = body.input;
    } catch {
      return reject('invalid_gateway_request', 422);
    }
    const cancel = new AbortController(),
      encoder = new TextEncoder();
    const stream = gateway.stream(
      { ...input, abortSignal: AbortSignal.any([request.signal, cancel.signal]) },
      ref,
      required,
    );
    return new Response(
      new ReadableStream({
        async pull(controller) {
          try {
            const next = await stream.next();
            if (next.done) controller.close();
            else controller.enqueue(encoder.encode(JSON.stringify(next.value) + '\n'));
          } catch {
            if (cancel.signal.aborted) return;
            controller.enqueue(encoder.encode('{"type":"error","error":"gateway_inference_failed"}\n'));
            controller.close();
          }
        },
        async cancel() {
          cancel.abort();
          await stream.return(undefined).catch(() => {});
        },
      }),
      { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } },
    );
  };
}

export function remoteGateway(tokens: GatewayTokens, fetchAt: RequestGateway): ModelGateway {
  check(tokens);
  const call = async (path: string, token: string, body?: unknown, signal?: AbortSignal) => {
    const result = await fetchAt(path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal,
      headers: {
        authorization: 'Bearer ' + token,
        ...(path === gatewayPaths.checks ? { 'x-synax-inference': 'Bearer ' + tokens.inference } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!result.ok) {
      const data = await readBoundedJson(result, 4096).catch(() => null);
      throw Error(publicErrors.has(data?.code) ? data.code : 'gateway_unavailable');
    }
    return result;
  };
  const models = async (body?: GatewayChange) =>
    gatewayViewSchema.parse(
      await readBoundedJson(await call(gatewayPaths.models, tokens.admin, body, AbortSignal.timeout(10000)), 6_000_000),
    );
  const report = async (path: string, input: object) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) if (value !== undefined) params.set(key, String(value));
    return readBoundedJson(
      await call(path + '?' + params, tokens.admin, undefined, AbortSignal.timeout(10000)),
      6_000_000,
    );
  };
  return {
    snapshot: () => models(),
    async diagnostics(input = {}) {
      return diagnosticsSchema.parse(await report(gatewayPaths.diagnostics, diagnosticQuery.parse(input)));
    },
    async check(input, signal) {
      const timeout = AbortSignal.timeout(20000);
      const response = await call(
        gatewayPaths.checks,
        tokens.admin,
        checkInput.parse(input),
        signal ? AbortSignal.any([timeout, signal]) : timeout,
      );
      return checkResult.parse(await readBoundedJson(response, 4096));
    },
    async costs(input = {}) {
      return costsSchema.parse(await report(gatewayPaths.costs, costQuery.parse(input)));
    },
    change: models,
    async *stream(request, ref, required) {
      const { abortSignal, ...input } = request;
      const cancelled = new AbortController();
      const signal = AbortSignal.any([
        cancelled.signal,
        AbortSignal.timeout(120000),
        ...(abortSignal ? [abortSignal] : []),
      ]);
      let finished: LanguageStreamPart | undefined;
      try {
        const res = await call(gatewayPaths.stream, tokens.inference, { ref, input, required }, signal);
        if (!res.body || !res.headers.get('content-type')?.startsWith('application/x-ndjson')) {
          await res.body?.cancel();
          throw Error();
        }
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let buffer = '';
        for await (const block of read(res.body, 8_000_000)) {
          buffer += decoder.decode(block, { stream: true });
          let index;
          while ((index = buffer.indexOf('\n')) >= 0) {
            const part: LanguageStreamPart = JSON.parse(buffer.slice(0, index));
            buffer = buffer.slice(index + 1);
            if (finished || !part || typeof part.type !== 'string' || part.type === 'error') throw Error();
            if (part.type === 'finish') finished = part;
            else yield part;
          }
          if (buffer.length > 2_000_000) throw Error();
        }
        if (buffer + decoder.decode() || !finished) throw Error();
        yield finished;
      } catch {
        throw Error('gateway_inference_failed');
      } finally {
        cancelled.abort();
      }
    },
  };
}
