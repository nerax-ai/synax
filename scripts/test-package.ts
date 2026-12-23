import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repository = resolve(import.meta.dir, '..');
const nerax = resolve(process.env.SYNAX_PACKAGE_NERAX_ROOT ?? join(repository, '../nerax'));
const evidence = mkdtempSync(join(tmpdir(), 'synax-packed-consumer-'));
const archives = join(evidence, 'archives');
const consumer = join(evidence, 'consumer');
const frozenConsumer = join(evidence, 'frozen-consumer');
for (const path of [archives, consumer, frozenConsumer]) mkdirSync(path);
console.log('package evidence retained: ' + evidence);
const env = {
  PATH: process.env.PATH ?? '',
  TMPDIR: tmpdir(),
  XDG_DATA_HOME: join(evidence, 'data'),
  XDG_CONFIG_HOME: join(evidence, 'config'),
  XDG_CACHE_HOME: join(evidence, 'cache'),
  XDG_STATE_HOME: join(evidence, 'state'),
};
let commandIndex = 0;
function run(label: string, command: string[], cwd: string): string {
  const result = Bun.spawnSync(command, { cwd, env, timeout: 120_000 });
  const output = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
  writeFileSync(join(evidence, ++commandIndex + '-' + label + '.log'), output);
  assert.equal(result.exitCode, 0, label + ' failed\n' + output + '\nEvidence: ' + evidence);
  console.log('passed ' + label);
  return output;
}
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const dependencies: Record<string, string> = {};
const inputs: Array<{ name: string; head: string; sha256: string; archive: string }> = [];
const synaxNames: string[] = [];
for (const [root, packages] of [
  [nerax, ['storage', 'logger', 'plugin']],
  [repository, ['sdk', 'core', 'server', 'web', 'cli']],
] as const) {
  const head = run(root === nerax ? 'nerax-head' : 'synax-head', ['git', 'rev-parse', 'HEAD'], root).trim();
  for (const name of packages) {
    const packageRoot = join(root, 'packages', name);
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
    assert.deepEqual(manifest.files, ['dist'], manifest.name + ' only publishes dist');
    const rootExport = manifest.exports?.['.'];
    for (const condition of ['types', 'require', 'import']) {
      assert.equal(typeof rootExport?.[condition], 'string', manifest.name + ' has ' + condition + ' entry');
      assert(existsSync(resolve(packageRoot, rootExport[condition])), manifest.name + ' missing built ' + condition);
    }
    const archive = join(archives, manifest.name.replace(/[@/]/g, '-') + '.tgz');
    run(
      'pack-' + name,
      [process.execPath, '--no-env-file', 'pm', 'pack', '--filename', archive, '--ignore-scripts', '--quiet'],
      packageRoot,
    );
    dependencies[manifest.name] = 'file:' + archive;
    inputs.push({ name: manifest.name, head, sha256: sha256(archive), archive });
    if (root === repository) synaxNames.push(manifest.name);
  }
}
// The consumer has its own compiler, types and immutable complete dependency lock.
for (const name of ['typescript', 'bun-types']) {
  dependencies[name] = JSON.parse(readFileSync(join(repository, 'node_modules', name, 'package.json'), 'utf8')).version;
}
writeFileSync(
  join(consumer, 'package.json'),
  JSON.stringify(
    {
      private: true,
      type: 'module',
      dependencies,
      overrides: Object.fromEntries(inputs.map((input) => [input.name, 'file:' + input.archive])),
    },
    null,
    2,
  ),
);
run('tarball-install', [process.execPath, '--no-env-file', 'install', '--ignore-scripts'], consumer);
for (const name of ['package.json', 'bun.lock']) copyFileSync(join(consumer, name), join(frozenConsumer, name));
run(
  'frozen-clean-install',
  [process.execPath, '--no-env-file', 'install', '--ignore-scripts', '--frozen-lockfile'],
  frozenConsumer,
);
assert.equal(sha256(join(consumer, 'bun.lock')), sha256(join(frozenConsumer, 'bun.lock')));
for (const { name } of inputs) {
  const installed = realpathSync(join(frozenConsumer, 'node_modules', name));
  assert(
    installed.startsWith(realpathSync(frozenConsumer) + '/'),
    name + ' must resolve inside the independent consumer',
  );
  assert(!existsSync(join(installed, 'src')), name + ' must not rely on published source');
}
writeFileSync(
  join(evidence, 'inputs.json'),
  JSON.stringify({ inputs, lockSha256: sha256(join(consumer, 'bun.lock')) }, null, 2),
);
for (const mode of ['commonjs', 'module']) {
  const load = mode === 'commonjs' ? 'require(name)' : 'await import(name)';
  run(
    'node-' + mode,
    [
      'node',
      '--input-type=' + mode,
      '-e',
      'for (const name of ' +
        JSON.stringify(synaxNames) +
        ') {' +
        'const api = ' +
        load +
        '; if (!Object.keys(api).length) throw new Error(name + " has no runtime exports");' +
        'if (name === "@synax-ai/core") for (const removed of ["EmbeddingClient","ImageClient","SpeechClient","VideoClient"]) {' +
        'if (removed in api) throw new Error("removed export " + removed);}}',
    ],
    frozenConsumer,
  );
}
copyFileSync(join(repository, 'scripts/fixtures/packed-runtime.mjs'), join(frozenConsumer, 'runtime.mjs'));
run('packed-runtime', ['node', 'runtime.mjs'], frozenConsumer);
writeFileSync(join(frozenConsumer, 'provider-validation.mjs'), `
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Synax } from '@synax-ai/core';
import { PluginRegistry, MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
const root = await mkdtemp(join(tmpdir(), 'synax-packed-provider-'));
const registry = new PluginRegistry({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'packed-provider', root, secretsBackend: new MemoryPluginSecretsBackend('packed') }) });
const logger = { debug() {}, info() {}, warn() {}, error() {}, scope() { return this; }, withContext() { return this; } };
const synax = new Synax({ registry, providers: [], groups: [], logger });
let created = 0;
const disposed = [];
try {
  await registry.start();
  const registration = await registry.register({
    manifest: { manifestVersion: 1, id: 'packed.provider', name: 'Packed', version: '1.0.0', runtime: { main: 'inline' }, contributes: { provider: { id: 'main', executable: true } } },
    setup(ctx) { ctx.bind({ type: 'provider', id: 'main', factory(_options, host) {
      const generation = ++created;
      host.defer(() => { disposed.push(generation); });
      return { id: host.instanceId, name: String(generation) };
    } }); },
  }, { enabled: true });
  assert(registration.accepted);
  assert.equal((await registration.operation.wait()).status, 'succeeded');
  await synax.addProvider({ id: 'main', use: 'packed.provider/main' });
  const old = synax.getProvider('main');
  await assert.rejects(synax.updateProvider({ id: 'main', use: 'packed.provider/main' }, {
    async validate(candidate, signal) {
      assert.equal(candidate.name, '2'); assert.equal(signal.aborted, false);
      assert.equal(synax.getProvider('main'), old);
      throw new Error('candidate rejected');
    },
  }), /candidate rejected/);
  assert.equal(synax.getProvider('main'), old);
  assert.deepEqual(disposed, [2]);
  await synax.updateProvider({ id: 'main', use: 'packed.provider/main' }, {
    async validate(candidate) { assert.equal(synax.getProvider('main'), old); assert.equal(candidate.name, '3'); },
  });
  assert.equal(synax.getProvider('main').name, '3');
  assert.deepEqual(disposed, [2, 1]);
} finally {
  await synax.close(); await registry.close(); await rm(root, { recursive: true, force: true });
}
assert.deepEqual(disposed, [2, 1, 3]);
console.log('packed provider validation: reject retains old, candidate cleanup and validated replacement passed');
`);
run('provider-validation', ['node', 'provider-validation.mjs'], frozenConsumer);
copyFileSync(join(repository, 'scripts/fixtures/packed-server.mjs'), join(frozenConsumer, 'server.mjs'));
run('packed-server', [process.execPath, '--no-env-file', 'server.mjs'], frozenConsumer);
copyFileSync(join(repository, 'packages/sdk/test/author-contracts/contracts.ts'), join(frozenConsumer, 'contracts.ts'));
writeFileSync(
  join(frozenConsumer, 'exports.ts'),
  [
    '// @ts-expect-error Internal paths are not public escape hatches.',
    "import { acquireResourceLeases } from '@synax-ai/core/dist/resource-leases';",
    '// @ts-expect-error Source paths are not distributed.',
    "import { PolicyDecision } from '@synax-ai/sdk/src/gateway/types';",
    '// @ts-expect-error Removed capability export is not available in declarations.',
    "import { EmbeddingClient } from '@synax-ai/core';",
  ].join('\n'),
);
writeFileSync(
  join(frozenConsumer, 'tsconfig.json'),
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        types: ['bun-types'],
      },
      include: ['contracts.ts', 'exports.ts'],
    },
    null,
    2,
  ),
);
run(
  'author-declarations',
  [process.execPath, '--no-env-file', join(frozenConsumer, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'],
  frozenConsumer,
);
writeFileSync(
  join(frozenConsumer, 'browser-entry.ts'),
  "import { SynaxWebClient } from '@synax-ai/web'; export { SynaxWebClient };",
);
writeFileSync(
  join(frozenConsumer, 'browser-build.ts'),
  [
    "const result = await Bun.build({ entrypoints: ['./browser-entry.ts'], target: 'browser',",
    "outdir: './browser', sourcemap: 'external' });",
    "if (!result.success) throw new AggregateError(result.logs, 'Browser bundle must not require Node/server code');",
    'for (const output of result.outputs) {',
    "if (!output.path.endsWith('.map')) continue;",
    'const map = await output.json();',
    'for (const source of map.sources) {',
    'if (/hono|@synax-ai\\/(?:core|server)|@nerax-ai\\/storage|plugin\\/dist\\/(?:manager\\/(?!types)|supply|runtime)/.test(source)) {',
    "throw new Error('Unexpected browser runtime dependency: ' + source);",
    '}}}',
  ].join('\n'),
);
run('web-browser-bundle', [process.execPath, '--no-env-file', 'browser-build.ts'], frozenConsumer);
console.log(
  'package-ok ' + inputs.length + ' tarballs; clean/frozen install, Node CJS/ESM, author declarations, browser bundle',
);
