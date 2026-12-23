import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { inspectPluginContributions, promptSchema } from '../src/schema-utils';

const fixture = join(import.meta.dir, '../../core/test/fixtures/mock-plugin');

describe('promptSchema', () => {
  test('returns an empty object for empty serializable schemas', async () => {
    expect(await promptSchema({})).toEqual({});
    expect(await promptSchema({ fields: [] })).toEqual({});
  });
});

describe('lease-free offline plugin inspection', () => {
  test('discovers canonical descriptors without state, artifact, runtime import, or writer lease side effects', async () => {
    const beforeFiles = readdirSync(fixture).sort();
    const beforeManifest = readFileSync(join(fixture, 'manifest.json'), 'utf8');

    const providers = await inspectPluginContributions([`file:${fixture}`], 'provider');

    expect(providers).toEqual([
      expect.objectContaining({
        pluginId: '@test/mock-plugin',
        contributionId: 'mock-provider',
        canonicalId: '@test/mock-plugin/mock-provider',
        type: 'provider',
      }),
    ]);
    expect(readdirSync(fixture).sort()).toEqual(beforeFiles);
    expect(readFileSync(join(fixture, 'manifest.json'), 'utf8')).toBe(beforeManifest);
    expect(readdirSync(fixture).some((name) => /lease|state|artifact/i.test(name))).toBe(false);
  });

  test('leaves source and desired-state bytes unchanged without importing runtime code or calling setup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synax-offline-proof-'));
    try {
      writeFileSync(
        join(root, 'manifest.json'),
        JSON.stringify({
          manifestVersion: 1,
          id: '@test/offline-proof',
          name: 'Offline Proof',
          version: '1.0.0',
          runtime: { main: 'index.js' },
          contributes: { provider: { id: 'main', executable: true } },
        }),
      );
      writeFileSync(join(root, 'desired-state.json'), '{"revision":7,"plugins":{}}\n');
      writeFileSync(
        join(root, 'index.js'),
        [
          "import { writeFileSync } from 'fs';",
          "writeFileSync(new URL('./runtime-imported', import.meta.url), 'imported');",
          "export default { setup() { writeFileSync(new URL('./setup-called', import.meta.url), 'called'); } };",
        ].join('\n'),
      );
      const before = directoryBytes(root);

      const descriptors = await inspectPluginContributions([`file:${root}`], 'provider');

      expect(descriptors.map((entry) => entry.canonicalId)).toEqual(['@test/offline-proof/main']);
      expect(directoryBytes(root)).toEqual(before);
      expect(readdirSync(root)).not.toContain('runtime-imported');
      expect(readdirSync(root)).not.toContain('setup-called');
      expect(readFileSync(join(root, 'desired-state.json'), 'utf8')).toBe('{"revision":7,"plugins":{}}\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function directoryBytes(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root)
      .sort()
      .map((name) => [name, readFileSync(join(root, name)).toString('base64')]),
  );
}
