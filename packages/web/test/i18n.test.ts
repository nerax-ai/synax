import { describe, expect, test } from 'bun:test';
import { createI18n } from '../src/i18n';
import { en } from '../src/locales/en';
import { zhCN } from '../src/locales/zh-CN';

describe('console locales', () => {
  test('default, selection, persistence and unsupported locale fallback', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const i18n = createI18n(storage);
    expect(i18n.locale()).toBe('en');
    i18n.select('zh-CN');
    expect(createI18n(storage).locale()).toBe('zh-CN');
    i18n.select('unsupported');
    expect(i18n.locale()).toBe('en');
  });

  test('messages have matching keys and placeholders and fall back to English', () => {
    expect(Object.keys(zhCN).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      const placeholders = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
      expect(placeholders(zhCN[key])).toEqual(placeholders(en[key]));
    }
    const i18n = createI18n(undefined, { en: { example: 'Hello {name}' }, 'zh-CN': {} });
    i18n.select('zh-CN');
    expect(i18n.t('example', { name: 'Synax' })).toBe('Hello Synax');
  });

  test('formats dates and numbers in the selected locale', () => {
    const i18n = createI18n();
    const date = new Date('2020-01-02T00:00:00Z');
    expect(i18n.number(1234.5)).toBe(new Intl.NumberFormat('en').format(1234.5));
    i18n.select('zh-CN');
    expect(i18n.date(date)).toBe(new Intl.DateTimeFormat('zh-CN').format(date));
  });
});

test('form labels and validation follow the selected language without changing configuration', async () => {
  const { language } = await import('../src/i18n');
  const { resources, providerConfig } = await import('../src/forms');
  language.select('en');
  expect(resources.providers.label).toBe('Providers');
  expect(() => providerConfig('', 'chat', 'https://example.com', 'KEY', [])).toThrow('ID');
  language.select('zh-CN');
  expect(resources.providers.label).toBe(zhCN.providers);
  expect(() => providerConfig('', 'chat', 'https://example.com', 'KEY', [])).toThrow(zhCN.invalidId);
  expect(providerConfig('main', 'chat', 'https://example.com', 'KEY', []).id).toBe('main');
  language.select('en');
});

test('dashboard navigation follows the current locale', async () => {
  const { language, pageLabels } = await import('../src/i18n');
  language.select('en');
  expect(pageLabels().home).toBe('Gateway overview');
  language.select('zh-CN');
  expect(pageLabels().home).toBe(zhCN.home);
  language.select('en');
});

test('known status labels switch languages while unknown values remain intact', async () => {
  const { language } = await import('../src/i18n');
  const { statusLabel } = await import('../src/ui');
  language.select('en');
  expect(statusLabel('running')).toBe('Running');
  expect(statusLabel('custom_value')).toBe('custom_value');
  language.select('zh-CN');
  expect(statusLabel('running')).toBe(zhCN.status_running);
  language.select('en');
});

test('overview guide renders translated empty-state text', async () => {
  const { language } = await import('../src/i18n');
  const { guide } = await import('../src/main');
  const inventory = { providers: [], groups: [], endpoints: [] };
  language.select('en');
  expect(guide(inventory)).toContain('Getting started');
  language.select('zh-CN');
  expect(guide(inventory)).toContain(zhCN.gettingStarted);
  language.select('en');
});

test('model validation uses the selected locale', async () => {
  const { language } = await import('../src/i18n');
  const { parseModel } = await import('../src/models');
  language.select('en');
  expect(() => parseModel(new FormData())).toThrow('Enter an upstream model ID.');
  language.select('zh-CN');
  expect(() => parseModel(new FormData())).toThrow(zhCN.modelIdRequired);
  language.select('en');
});

test('storage failures retain a session selection and interpolation preserves input', () => {
  const storage = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  const i18n = createI18n(storage, { en: { message: 'Value: {value}' }, 'zh-CN': { message: 'Value: {value}' } });
  i18n.select('zh-CN');
  expect(i18n.locale()).toBe('zh-CN');
  const input = '<b>' + zhCN.provider + '</b>';
  expect(i18n.t('message', { value: input })).toContain(input);
});

test('model page empty state follows the selected locale', async () => {
  const { language } = await import('../src/i18n');
  const { installModels } = await import('../src/models');
  const target = { innerHTML: '' } as HTMLElement;
  const inventory = { providers: [], groups: [], endpoints: [] };
  language.select('en');
  installModels(
    target,
    {} as HTMLDialogElement,
    inventory,
    {} as never,
    '',
    () => {},
    () => {},
    false,
  );
  expect(target.innerHTML).toContain('Add a provider first');
  language.select('zh-CN');
  installModels(
    target,
    {} as HTMLDialogElement,
    inventory,
    {} as never,
    '',
    () => {},
    () => {},
    false,
  );
  expect(target.innerHTML).toContain(zhCN.addProviderFirst);
  language.select('en');
});

test('unknown dotted status identifiers retain their original spelling', async () => {
  const { language } = await import('../src/i18n');
  const { statusLabel } = await import('../src/ui');
  language.select('en');
  expect(statusLabel('custom.value')).toBe('custom.value');
});

test('model editor renders translated labels without changing model identifiers', async () => {
  const { language } = await import('../src/i18n');
  const { modelFields } = await import('../src/models');
  const model = { id: 'model-01', name: 'Model' };
  language.select('en');
  expect(modelFields(model)).toContain('Display name');
  language.select('zh-CN');
  expect(modelFields(model)).toContain(zhCN.modelDisplayName);
  expect(modelFields(model)).toContain('model-01');
  language.select('en');
});

test('diagnostic form labels follow the current locale', async () => {
  const { language } = await import('../src/i18n');
  const { observationPanel } = await import('../src/observations');
  language.select('en');
  expect(observationPanel()).toContain('Search requests');
  language.select('zh-CN');
  expect(observationPanel()).toContain(zhCN.searchRequests);
  language.select('en');
});

test('model descriptions retain very small configured prices', async () => {
  const { language } = await import('../src/i18n');
  const { modelDescription } = await import('../src/models');
  language.select('en');
  expect(modelDescription({ id: 'm', name: 'm', cost: { input: 0.000000000001, output: 1 } })).toContain(
    '0.000000000001',
  );
});

test('source and tests contain no untranslated Han text and literal message keys exist', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  async function scan(root: URL, checkKeys: boolean) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const path = new URL(entry.name + (entry.isDirectory() ? '/' : ''), root);
      if (entry.isDirectory()) { await scan(path, checkKeys); continue; }
      if (entry.name === 'zh-CN.ts' && root.pathname.endsWith('/locales/')) continue;
      if (!/\.(ts|html|css)$/.test(entry.name)) continue;
      const source = await readFile(path, 'utf8');
      expect(source).not.toMatch(/\p{Script=Han}/u);
      if (!checkKeys || root.pathname.endsWith('/locales/')) continue;
      for (const match of source.matchAll(/\b(?:t|language\.t)\('([A-Za-z][\w-]*)'\s*[,)]/g))
        expect(Object.hasOwn(en, match[1])).toBe(true);
    }
  }
  await scan(new URL('../src/', import.meta.url), true);
  await scan(new URL('../test/', import.meta.url), false);
});

test('message lookup ignores inherited object properties', () => {
  const i18n = createI18n(undefined, { en: { constructor: 'Constructor label' }, 'zh-CN': {} });
  i18n.select('zh-CN');
  expect(i18n.t('constructor')).toBe('Constructor label');
});

test('unknown labels are visible without exposing the lookup key', () => {
  const i18n = createI18n();
  expect(i18n.t('missingKey')).toBe(en.status_unavailable);
});
