import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

const repoRoot = join(import.meta.dir, '../../..');

describe('package boundaries', () => {
  test('core does not import server, cli, web, or HTTP framework packages', () => {
    const imports = collectImports(join(repoRoot, 'packages/core/src'));

    expect(imports.filter((item) => item.includes('@synax-ai/server'))).toEqual([]);
    expect(imports.filter((item) => item.includes('@synax-ai/cli'))).toEqual([]);
    expect(imports.filter((item) => item.includes('@synax-ai/web'))).toEqual([]);
    expect(imports.filter((item) => item === 'hono' || item.startsWith('hono/'))).toEqual([]);
  });

  test('core package does not depend on storage-backed quota or billing infrastructure', () => {
    const manifest = JSON.parse(readFileSync(join(repoRoot, 'packages/core/package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const dependencies = Object.keys({
      ...(manifest.dependencies ?? {}),
      ...(manifest.devDependencies ?? {}),
    });

    expect(dependencies.filter((item) => item.includes('redis'))).toEqual([]);
    expect(dependencies.filter((item) => item.includes('sqlite'))).toEqual([]);
    expect(dependencies.filter((item) => item.includes('postgres'))).toEqual([]);
    expect(dependencies.filter((item) => item.includes('prisma'))).toEqual([]);
    expect(dependencies.filter((item) => item.includes('billing'))).toEqual([]);
    expect(dependencies.filter((item) => item === '@nerax-ai/storage')).toEqual([]);
  });

  test('web package consumes server APIs without importing core', () => {
    const imports = collectImports(join(repoRoot, 'packages/web/src'));

    expect(imports.filter((item) => item.includes('@synax-ai/core'))).toEqual([]);
  });
});

function collectImports(dir: string): string[] {
  const imports: string[] = [];
  for (const file of listTypeScriptFiles(dir)) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\bimport(?:\s+type)?(?:[\s\S]*?\sfrom\s*)?['"]([^'"]+)['"]/g)) {
      imports.push(match[1]);
    }
    for (const match of source.matchAll(/\bexport(?:\s+type)?[\s\S]*?\sfrom\s*['"]([^'"]+)['"]/g)) {
      imports.push(match[1]);
    }
  }
  return imports;
}

function listTypeScriptFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      files.push(...listTypeScriptFiles(path));
      continue;
    }
    if (entry.endsWith('.ts') || entry.endsWith('.tsx')) files.push(path);
  }
  return files;
}
