import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { execFileSync } from 'child_process';
import { FileConfigStore } from '../src/config-store';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

let tmpDir: string;
let testPath: string;

describe('FileConfigStore', () => {
  let store: FileConfigStore;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'synax-config-store-test-'));
    testPath = join(tmpDir, 'config', 'synax.json');
    store = new FileConfigStore(testPath);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('should return empty config when file does not exist', async () => {
    const config = await store.getConfig();
    expect(config).toEqual({ providers: [], groups: [], plugins: [], endpoints: [], api: [] });
  });

  test('should add and retrieve provider', async () => {
    await store.addProvider({ id: 'test', use: 'openai' });
    const config = await store.getConfig();
    expect(config.providers).toHaveLength(1);
    expect(config.providers[0].id).toBe('test');
  });

  test('should update provider', async () => {
    await store.addProvider({ id: 'test', use: 'openai' });
    await store.updateProvider('test', { id: 'test', use: 'anthropic' });
    const config = await store.getConfig();
    expect(config.providers[0].use).toBe('anthropic');
  });

  test('should remove provider', async () => {
    await store.addProvider({ id: 'test', use: 'openai' });
    await store.removeProvider('test');
    const config = await store.getConfig();
    expect(config.providers).toHaveLength(0);
  });

  test('should preserve boolean behavior for missing updates and removes', async () => {
    expect(await store.updateProvider('missing', { id: 'missing', use: 'openai' })).toBe(false);
    expect(await store.removeGroup('missing')).toBe(false);
    expect(await store.removeEndpoint('missing')).toBe(false);
  });

  test('missing updates and removes do not create config files', async () => {
    expect(await store.updateProvider('missing', { id: 'missing', use: 'openai' })).toBe(false);
    expect(await store.removeGroup('missing')).toBe(false);

    expect(existsSync(testPath)).toBe(false);
  });

  test('missing removes leave existing config file unchanged', async () => {
    const raw = JSON.stringify({ providers: [{ id: 'test', use: 'openai' }] }, null, 2);
    mkdirSync(join(tmpDir, 'config'), { recursive: true });
    writeFileSync(testPath, raw, 'utf8');
    const before = statSync(testPath).mtimeMs;

    expect(await store.removeProvider('missing')).toBe(false);

    expect(existsSync(testPath)).toBe(true);
    expect(statSync(testPath).mtimeMs).toBe(before);
  });

  test('should coordinate concurrent config updates', async () => {
    const first = new FileConfigStore(testPath);
    const second = new FileConfigStore(testPath);

    await Promise.all([
      first.addProvider({ id: 'openai', use: 'openai' }),
      second.addGroup({ id: 'default', members: [{ provider: 'openai', model: 'gpt-4' }] }),
    ]);

    const config = await store.getConfig();
    expect(config.providers?.map((p) => p.id)).toEqual(['openai']);
    expect(config.groups?.map((g) => g.id)).toEqual(['default']);
  });

  test('shared-file endpoint admission checks canonical path ownership inside the existing transaction', async () => {
    const first = new FileConfigStore(testPath);
    const second = new FileConfigStore(testPath);
    const results = await Promise.allSettled([
      first.addEndpoint({ use: 'test.first/endpoint', basePath: '/shared/' }),
      second.addEndpoint({ use: 'test.second/endpoint', basePath: '/shared' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'plugin_route_conflict' },
    });
    expect((await store.getConfig()).endpoints).toHaveLength(1);
  });

  test('explicit API final prefixes conflict but absent plugin defaults are not guessed', async () => {
    await store.updateConfig({ api: [{ use: 'test.api/tools', basePath: '/tools/' }] });
    await expect(store.addEndpoint({ use: 'test.endpoint/one', basePath: '/api/tools' })).rejects.toMatchObject({
      code: 'plugin_route_conflict',
    });
    await store.addEndpoint({ use: 'test.endpoint/default' });
    await store.addEndpoint({ use: 'test.endpoint/root', basePath: '/' });
    expect((await store.getConfig()).endpoints).toHaveLength(2);
  });

  test('should surface corrupt JSON instead of resetting config', async () => {
    mkdirSync(join(tmpDir, 'config'), { recursive: true });
    writeFileSync(testPath, '{{corrupt', 'utf8');

    await expect(store.getConfig()).rejects.toMatchObject({
      code: 'corrupt_json',
    });
    await expect(store.addProvider({ id: 'test', use: 'openai' })).rejects.toMatchObject({
      code: 'corrupt_json',
    });
  });

  test('forApp should use an isolated XDG config location', () => {
    const xdgRoots = {
      XDG_CONFIG_HOME: join(tmpDir, 'xdg-config'),
      XDG_DATA_HOME: join(tmpDir, 'xdg-data'),
      XDG_CACHE_HOME: join(tmpDir, 'xdg-cache'),
      XDG_STATE_HOME: join(tmpDir, 'xdg-state'),
    };
    const output = execFileSync(
      process.execPath,
      [
        '-e',
        `import { FileConfigStore } from ${JSON.stringify(new URL('../src/config-store.ts', import.meta.url).href)}; process.stdout.write(FileConfigStore.forApp('synax').path);`,
      ],
      { env: { ...process.env, ...xdgRoots }, encoding: 'utf8' },
    ).trim();

    expect(output).toBe(join(xdgRoots.XDG_CONFIG_HOME, 'synax', 'synax.json'));
    for (const root of Object.values(xdgRoots)) {
      expect(existsSync(join(root, 'synax'))).toBe(true);
    }
  });
});
