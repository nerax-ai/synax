import { strict as assert } from 'node:assert';
import { Synax } from '@synax-ai/core';
import { GatewayRejectionError, gatewayRejectionStatusCode } from '@synax-ai/sdk';

const calls = [];
const events = [];
const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  scope() {
    return this;
  },
  withContext() {
    return this;
  },
};
const messages = [
  {
    role: 'user',
    content: [
      { type: 'file', data: new Uint8Array([1]), mediaType: 'image/png' },
      { type: 'file', data: new Uint8Array([2]), mediaType: 'audio/wav' },
    ],
  },
];
const provider = {
  id: 'mock',
  name: 'mock',
  language: {
    async generate(request) {
      assert.deepEqual(request.messages, messages);
      return { id: 'reply', created: 1, model: request.model, choices: [], usage: { inputTokens: 3, outputTokens: 2 } };
    },
    async *stream() {},
    async models() {
      return [];
    },
  },
};
const config = {
  logger,
  providers: [provider],
  groups: [{ id: 'chat', members: [{ provider: 'mock', model: 'model' }] }],
};
const synax = new Synax({
  ...config,
  recorders: [
    (event) => {
      events.push(event);
    },
  ],
  resourceLeases: [
    (context) => ({
      kind: 'allow',
      lease: {
        release() {
          calls.push(`release:${context.scope}`);
        },
        finalize() {
          calls.push(`finalize:${context.scope}`);
        },
      },
    }),
  ],
});
assert.equal((await synax.language.generate({ model: 'chat', messages })).model, 'model');
assert.deepEqual(calls, ['release:attempt', 'finalize:attempt', 'release:request', 'finalize:request']);
assert.deepEqual(events.find((event) => event.type === 'request:end').rawUsage, { inputTokens: 3, outputTokens: 2 });
for (const missing of ['embedding', 'image', 'speech', 'video']) assert.equal(missing in synax, false);
for (const kind of ['throttle', 'quota_exceeded', 'capacity_exceeded']) {
  const rejected = new Synax({
    ...config,
    policies: [() => ({ rejection: { kind, reason: 'external policy', retryAfterMs: 1500, remaining: 0 } })],
  });
  await assert.rejects(rejected.language.generate({ model: 'chat', messages }), (error) => {
    assert(error instanceof GatewayRejectionError);
    assert.equal(error.rejection.retryAfterMs, 1500);
    assert.equal(error.rejection.remaining, 0);
    assert.equal(gatewayRejectionStatusCode(error.rejection.kind), kind === 'capacity_exceeded' ? 503 : 429);
    return true;
  });
}
const privateFailure = new Error('syntheticBareCredentialValue938');
privateFailure.name = privateFailure.message;
const diagnostics = [];
const failing = new Synax({
  ...config,
  logger: {
    ...logger,
    warn(message) {
      diagnostics.push(message);
    },
  },
  recorders: [
    (event) => {
      diagnostics.push(event);
    },
  ],
  providers: [
    {
      ...provider,
      language: {
        ...provider.language,
        async generate() {
          throw privateFailure;
        },
        async *stream() {
          yield { type: 'text-delta', id: 'part', delta: 'hello' };
          throw privateFailure;
        },
      },
    },
  ],
});
await assert.rejects(failing.language.generate({ model: 'chat', messages }), (error) => {
  assert.equal(error.errors[0].error, privateFailure);
  return true;
});
const failedStream = failing.language.stream({ model: 'chat', messages });
assert.equal((await failedStream.next()).value.delta, 'hello');
await assert.rejects(failedStream.next(), (error) => error === privateFailure);
assert(diagnostics.length > 0);
assert(!JSON.stringify(diagnostics).includes(privateFailure.message));
console.log(
  'packed runtime: multimodal, Recorder, lease cleanup, rejection metadata, status semantics and diagnostic secrecy passed',
);

// This consumer intentionally installs no protocol plugin.
const standalone = new Synax({ logger, providers: [], groups: [] });
assert.equal(typeof standalone.decision.askBatch, 'function');
assert.equal((await standalone.decision.askBoolean({ model: 'missing', state: {}, instructions: 'Ready?' })).status, 'unavailable');
await standalone.close();
