import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JevDecisionClient, Synax } from '../dist/index.mjs';

test('built Synax language and optional finite decision run directly on Node without Bun APIs', async () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {}, scope() { return this; }, withContext() { return this; } };
  const hosts = ['alice', 'bob'].map(owner => new Synax({ logger, providers: [{ id: 'same', name: 'same', language: {
    async generate() { return { id: owner, model: 'model', created: 0, choices: [] }; },
    async *stream() { yield { type: 'text-delta', id: 'reply', delta: owner }; yield { type: 'finish', finishReason: 'stop' }; },
    async models() { return []; },
  } }], groups: [{ id: 'chat', members: [{ provider: 'same', model: 'model' }] }] }));
  try {
    const responses = await Promise.all(hosts.map(host => host.language.generate({ model: 'chat', messages: [] })));
    assert.deepEqual(responses.map(response => response.id), ['alice', 'bob']);
    const decisions = new JevDecisionClient({ apiKey: 'node-synthetic-key', model: 'node-model', fetch: async () => Response.json({
      model: 'node-model', answers: { selection: { type: 'choice', choice: 'ops', confidence: 1, probabilities: { ops: 1 } } },
    }) });
    const request = { question: 'Choose an authorized Agent', state: { prompt: 'inspect' }, candidates: [{ id: 'ops', description: 'Read-only inspection' }] };
    assert.equal((await decisions.decide(request)).choice, 'ops');
    assert.deepEqual(await new JevDecisionClient({ enabled: false }).decide(request), { status: 'unavailable', reason: 'disabled' });
    const cancelled = new JevDecisionClient({ apiKey: 'node-synthetic-key', fetch: async () => new Promise(() => {}) });
    assert.deepEqual(await cancelled.decide({ ...request, timeoutMs: 10 }), { status: 'unavailable', reason: 'timeout' });
  } finally { await Promise.all(hosts.map(host => host.close())); }
});
