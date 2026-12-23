import { describe, expect, test } from 'bun:test';
import { redactSecrets } from '../src';

describe('redactSecrets', () => {
  test('redacts common secret keys without mutating input', () => {
    const input = {
      apiKey: 'sk-test',
      nested: {
        authorization: 'Bearer token',
        safe: 'visible',
        sessionToken: 'session-secret',
      },
      list: [{ token: 'abc' }],
      authToken: 'remote-secret',
    };

    const output = redactSecrets(input);

    expect(output.apiKey).toBe('[REDACTED]');
    expect(output.nested.authorization).toBe('[REDACTED]');
    expect(output.nested.sessionToken).toBe('[REDACTED]');
    expect(output.nested.safe).toBe('visible');
    expect(output.list[0].token).toBe('[REDACTED]');
    expect(output.authToken).toBe('[REDACTED]');
    expect(input.apiKey).toBe('sk-test');
  });

  test('redacts bearer values even when key is not secret-like', () => {
    expect(redactSecrets({ header: 'Bearer abc' }).header).toBe('[REDACTED]');
  });

  test('does not redact token usage counters', () => {
    const output = redactSecrets({
      usage: {
        totalTokens: { value: 42 },
        inputTokens: { total: 20 },
        keyCount: 2,
        firstTokenMs: 30,
      },
    });

    expect(output.usage.totalTokens.value).toBe(42);
    expect(output.usage.inputTokens.total).toBe(20);
    expect(output.usage.keyCount).toBe(2);
    expect(output.usage.firstTokenMs).toBe(30);
  });

  test('redacts bare key and private key names', () => {
    const output = redactSecrets({
      key: 'raw-secret-value',
      privateKey: 'private-secret',
      signingKey: 'signing-secret',
      nested: {
        publicKeyId: 'safe-key-id',
      },
    });

    expect(output.key).toBe('[REDACTED]');
    expect(output.privateKey).toBe('[REDACTED]');
    expect(output.signingKey).toBe('[REDACTED]');
    expect(output.nested.publicKeyId).toBe('safe-key-id');
  });

  test('redacts inline secret reference values while keeping source names visible', () => {
    const output = redactSecrets({
      providerRef: { source: 'inline', value: 'sk-test' },
      envKey: { source: 'env', name: 'OPENAI_API_KEY' },
    });

    expect(output.providerRef.value).toBe('[REDACTED]');
    expect(output.envKey.name).toBe('OPENAI_API_KEY');
  });

  test('redacts inline private key assignment strings', () => {
    expect(redactSecrets('provider failed privateKey=secret signingKey=secret key=secret')).toBe(
      'provider failed privateKey=[REDACTED] signingKey=[REDACTED] key=[REDACTED]',
    );
  });
});
