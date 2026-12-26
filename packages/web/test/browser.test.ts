import { afterAll, beforeAll, expect, test } from 'bun:test';
import { zhCN } from '../src/locales/zh-CN';

const playwrightPath = process.env.SYNAX_PLAYWRIGHT_MODULE;
const browserTest = playwrightPath ? test : test.skip;
let browser: any;
let script = '';
const pageErrors: string[] = [];

beforeAll(async () => {
  if (!playwrightPath) return;
  const bundle = await Bun.build({ entrypoints: ['./packages/web/src/main.ts'], target: 'browser' });
  if (!bundle.success) throw new Error('Browser bundle failed');
  script = await bundle.outputs[0].text();
  const { chromium } = await import(playwrightPath);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
}, 35_000); // Allow Playwright's 30s Chrome startup deadline on cold runners.
afterAll(async () => {
  await browser?.close();
});

async function newPage(
  options: { denySave?: boolean; allowSave?: boolean; allowModelSave?: boolean; sample?: boolean } = {},
) {
  const modelWrites: any[] = [];
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  page.on('pageerror', (error: Error) => pageErrors.push(error.message));
  await page.route('**/*', async (route: any) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'POST' && url.pathname === '/api/providers' && options.allowSave)
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, data: {} }) });
    if (req.method() === 'POST' && url.pathname === '/api/providers' && options.denySave)
      return route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, error: 'forbidden' }),
      });
    if (req.method() === 'POST' && url.pathname === '/api/providers/main/discover-models')
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: [{ id: 'candidate-1', name: zhCN.provider }] }),
      });
    if (req.method() === 'PUT' && url.pathname === '/api/providers/main/models' && options.allowModelSave) {
      const payload = req.postDataJSON();
      modelWrites.push(payload);
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, data: payload }) });
    }
    if (req.method() !== 'GET') throw new Error('Unexpected mutation: ' + url.pathname);
    if (url.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html><body><div data-synax-app></div><script type="module" src="/dashboard.js"></script></body></html>',
      });
    if (url.pathname === '/dashboard.js') return route.fulfill({ contentType: 'application/javascript', body: script });
    const data: Record<string, unknown> = {
      '/api/providers': [
        {
          id: 'main',
          use: '@synax-ai/provider-openai-chat/openai-chat',
          options: { baseURL: 'https://example.test' },
          models: [{ id: 'model-1', name: zhCN.provider }],
        },
      ],
      '/api/groups': [],
      '/api/endpoints': [],
      '/api/runtime/status': {
        runtime: { display: 'running', health: 'healthy' },
        providers: [],
        groups: [],
        dispatchers: [],
      },
      '/api/providers/main/models': { revision: 'r1', models: [{ id: 'model-1', name: zhCN.provider }] },
      '/api/diagnostics': {
        groups: ['group-1'],
        requests: [],
        members: [],
        observedAt: 0,
        coverage: { isPartial: false, droppedCount: 0 },
      },
      '/api/costs': { by: 'group', rows: [], coverage: { isPartial: false } },
      '/api/operations': { events: [] },
      '/api/analytics/summary': {
        requestCount: 0,
        successRate: 0,
        failureRate: 0,
        rpm: 0,
        tpm: 0,
        tokenTotal: 0,
        currentConcurrency: 0,
      },
    };
    if (options.sample && url.pathname === '/api/diagnostics')
      data[url.pathname] = {
        groups: ['group-1'],
        members: [],
        observedAt: 1,
        coverage: { isPartial: true, droppedCount: 4 },
        requests: [
          {
            id: 'req-1',
            group: 'group-1',
            requested: 'group-1',
            provider: 'main',
            model: zhCN.provider + '<img>',
            at: 1,
            status: 'custom.status',
            finishReason: 'custom_finish',
            validation: false,
            incomplete: false,
            attempts: 1234,
            fallbacks: 1,
            toolCalls: { count: 1, names: [zhCN.provider] },
            steps: [
              {
                provider: 'main',
                model: zhCN.provider,
                at: 1,
                kind: 'called',
                reason: 'custom.reason',
                durationMs: 3,
                finishReason: 'custom_finish',
              },
            ],
          },
        ],
      };
    if (options.sample && url.pathname === '/api/costs')
      data[url.pathname] = {
        by: 'group',
        coverage: { isPartial: false },
        rows: [
          {
            key: zhCN.provider,
            requests: 1234,
            calls: 2,
            partial: false,
            input: 12,
            output: 3,
            regular: 10,
            cacheRead: 2,
            cacheWrite: null,
            reasoning: 1,
            estimatedUsd: 0.02,
            reportedUsd: null,
          },
        ],
      };
    if (!(url.pathname in data)) throw new Error('Unexpected request: ' + url.pathname);
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data: data[url.pathname] }),
    });
  });
  await page.goto('https://synax.test/');
  return { page, context, modelWrites };
}

browserTest(
  'language switch retains diagnostic input and dialog drafts',
  async () => {
    const { page, context } = await newPage();
    try {
      await page
        .getByRole('link', { name: /Request diagnostics/ })
        .first()
        .click();
      const input = page.locator('[name=requestId]');
      await input.fill(zhCN.provider + '-request');
      await page.locator('[data-language]').selectOption('zh-CN');
      await page.waitForFunction(
        (expected: string) =>
          (document.querySelector('[name=requestId]') as HTMLInputElement | null)?.value === expected,
        zhCN.provider + '-request',
      );
      expect(await input.inputValue()).toBe(zhCN.provider + '-request');
      await page
        .getByRole('link', { name: new RegExp(zhCN.providers) })
        .first()
        .click();
      await page.locator('[data-add=providers]').first().click();
      await page.locator('dialog [name=id]').fill('draft-provider');
      await page.locator('dialog [data-language]').selectOption('en');
      await expect(page.locator('dialog [name=id]').inputValue()).resolves.toBe('draft-provider');
      expect(await page.locator('dialog').getByRole('button', { name: 'Save Providers' }).count()).toBe(1);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30000,
);

browserTest(
  'model and group drafts survive switching language',
  async () => {
    const { page, context } = await newPage();
    try {
      await page.locator('[data-page=models]').click();
      await page.locator('[data-action=add]').click();
      const id = page.locator('dialog [name=id]');
      await id.fill(zhCN.provider + '-model');
      await page.locator('dialog [name=streaming]').selectOption('false');
      await page.locator('dialog [data-language]').selectOption('zh-CN');
      expect(await id.inputValue()).toBe(zhCN.provider + '-model');
      expect(await page.locator('dialog [name=streaming]').inputValue()).toBe('false');
      expect(await page.locator('dialog').innerText()).toContain(zhCN.modelCapabilities);
      await page.locator('dialog [data-dismiss]').first().click();
      await page.locator('[data-page=groups]').click();
      await page.locator('[data-add=groups]').first().click();
      await page.locator('dialog [name=id]').fill('draft-group');
      await page
        .locator('dialog [name=model]')
        .first()
        .fill(zhCN.provider + '-first');
      await page.locator('dialog [data-member]').click();
      await page
        .locator('dialog [name=model]')
        .nth(1)
        .fill(zhCN.provider + '-second');
      await page.locator('dialog [data-language]').selectOption('en');
      expect(await page.locator('dialog [name=id]').inputValue()).toBe('draft-group');
      expect(
        await page.locator('dialog [name=model]').evaluateAll((els: HTMLInputElement[]) => els.map((el) => el.value)),
      ).toEqual([zhCN.provider + '-first', zhCN.provider + '-second']);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30000,
);

browserTest(
  'cost filters and model search survive switching language',
  async () => {
    const { page, context } = await newPage();
    try {
      await page.locator('[data-page=costs]').click();
      const costSelects = page.locator('[data-usage] select');
      await costSelects.nth(0).selectOption('model');
      await costSelects.nth(1).selectOption('24');
      await costSelects.nth(2).selectOption('all');
      await page.locator('header [data-language]').selectOption('zh-CN');
      await page.waitForFunction(
        () => (document.querySelectorAll('[data-usage] select')[0] as HTMLSelectElement | undefined)?.value === 'model',
      );
      expect(await costSelects.evaluateAll((els: HTMLSelectElement[]) => els.map((el) => el.value))).toEqual([
        'model',
        '24',
        'all',
      ]);
      await page.locator('[data-page=models]').click();
      const search = page.locator('[data-local] input[type=search]');
      await search.fill(zhCN.provider);
      await page.locator('header [data-language]').selectOption('en');
      await page.waitForFunction(
        (expected: string) =>
          (document.querySelector('[data-local] input[type=search]') as HTMLInputElement | null)?.value === expected,
        zhCN.provider,
      );
      expect(await search.inputValue()).toBe(zhCN.provider);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30000,
);

browserTest(
  'selected import candidates remain selected and actionable after switching',
  async () => {
    const { page, context } = await newPage();
    try {
      await page.locator('[data-page=models]').click();
      await page.locator('[data-action=discover]').click();
      await page.locator('dialog [name=pick]').check();
      expect(await page.locator('dialog [type=submit]').isEnabled()).toBe(true);
      await page.locator('dialog [data-language]').selectOption('zh-CN');
      expect(await page.locator('dialog [name=pick]').isChecked()).toBe(true);
      expect(await page.locator('dialog [type=submit]').isEnabled()).toBe(true);
    } finally {
      await context.close();
    }
  },
  30000,
);

browserTest(
  'all pages expose named controls in both languages and persist the locale',
  async () => {
    const { page, context } = await newPage();
    try {
      for (const locale of ['en', 'zh-CN']) {
        await page.locator('header [data-language]').selectOption(locale);
        for (const section of ['home', 'providers', 'models', 'groups', 'endpoints', 'diagnostics', 'costs', 'logs']) {
          await page.locator(`[data-page=${section}]`).click();
          await page.locator(`[data-page=${section}][aria-current=page]`).waitFor();
          await page.waitForFunction(() => !document.querySelector('[data-view] .loading'));
          const missing = await page.evaluate(() =>
            Array.from(document.querySelectorAll<HTMLElement>('button,input,select,textarea,a[href]'))
              .filter(
                (el) => el.getClientRects().length > 0 && !(el instanceof HTMLInputElement && el.type === 'hidden'),
              )
              .filter((el) => {
                const input = el as HTMLInputElement;
                return (
                  !el.getAttribute('aria-label')?.trim() &&
                  !el.getAttribute('aria-labelledby')?.trim() &&
                  !input.labels?.length &&
                  !el.textContent?.trim() &&
                  !el.getAttribute('title')?.trim()
                );
              })
              .map((el) => el.outerHTML),
          );
          expect(missing).toEqual([]);
        }
      }
      await page.reload();
      await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
      expect(await page.locator('header [data-language]').inputValue()).toBe('zh-CN');
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30000,
);

browserTest(
  'closing a translated model dialog keeps the existing search',
  async () => {
    const { page, context } = await newPage();
    try {
      await page.locator('[data-page=models]').click();
      const search = page.locator('[data-local] input[type=search]');
      await search.fill(zhCN.provider);
      await page.locator('[data-action=add]').click();
      await page.locator('dialog [data-language]').selectOption('zh-CN');
      const reloaded = page.waitForResponse((response: any) => response.url().includes('/api/providers/main/models'));
      await page.locator('dialog [data-dismiss]').first().click();
      await reloaded;
      await page.waitForFunction(
        (value: string) =>
          (document.querySelector('[data-local] input[type=search]') as HTMLInputElement | null)?.value === value,
        zhCN.provider,
      );
      expect(await search.inputValue()).toBe(zhCN.provider);
    } finally {
      await context.close();
    }
  },
  15000,
);

browserTest(
  'keyboard operation and narrow translated dialogs keep controls usable',
  async () => {
    const { page, context } = await newPage();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('[data-page=providers]').focus();
      await page.keyboard.press('Enter');
      await page.locator('[data-add=providers]').first().focus();
      await page.keyboard.press('Enter');
      const dialog = page.locator('dialog');
      await dialog.locator('[data-language]').focus();
      await page.keyboard.press('s');
      await page.keyboard.press('Tab');
      expect(await dialog.locator('[data-language]').inputValue()).toBe('zh-CN');
      expect(await dialog.getAttribute('aria-labelledby')).toBe('editor-title');
      const missing = await dialog.locator('button,input,select').evaluateAll((elements: HTMLElement[]) =>
        elements
          .filter((el) => el.getClientRects().length > 0)
          .filter(
            (el) =>
              !el.getAttribute('aria-label')?.trim() &&
              !(el as HTMLInputElement).labels?.length &&
              !el.textContent?.trim(),
          )
          .map((el) => el.outerHTML),
      );
      expect(missing).toEqual([]);
      const overflow = await page.evaluate(() => ({
        width: document.documentElement.clientWidth,
        scroll: document.documentElement.scrollWidth,
      }));
      expect(overflow.scroll).toBeLessThanOrEqual(overflow.width);
      const dialogOverflow = await dialog.evaluate((element: HTMLElement) => ({
        width: element.clientWidth,
        scroll: element.scrollWidth,
      }));
      expect(dialogOverflow.scroll).toBeLessThanOrEqual(dialogOverflow.width);
      await page.keyboard.press('Escape');
      expect(await dialog.isVisible()).toBe(false);
    } finally {
      await context.close();
    }
  },
  15000,
);

browserTest(
  'provider form validation and permission errors use both locales',
  async () => {
    for (const locale of ['en', 'zh-CN']) {
      const { page, context } = await newPage({ denySave: true });
      try {
        if (locale === 'zh-CN') await page.locator('header [data-language]').selectOption(locale);
        await page.locator('[data-page=providers]').click();
        await page.locator('[data-add=providers]').first().click();
        const dialog = page.locator('dialog');
        await dialog.locator('[name=id]').fill('invalid/id');
        await dialog.locator('[name=variable]').fill('SYNAX_KEY');
        await dialog.locator('[type=submit]').click();
        expect(await dialog.locator('[role=alert]').innerText()).toBe(
          locale === 'en'
            ? 'ID must start with a letter or number and contain at most 64 letters, numbers, hyphens, underscores or dots.'
            : zhCN.invalidId,
        );
        await dialog.locator('[name=id]').fill('valid-id');
        await dialog.locator('[type=submit]').click();
        await page.waitForFunction(
          (expected: string) => document.querySelector('dialog [role=alert]')?.textContent === expected,
          locale === 'en' ? 'Management permission required. Use the administrator entry point.' : zhCN.adminRequired,
        );
      } finally {
        await context.close();
      }
    }
  },
  15000,
);

browserTest(
  'diagnostics and costs translate generated labels while preserving identifiers and model data',
  async () => {
    const { page, context } = await newPage({ sample: true });
    try {
      await page.locator('[data-page=diagnostics]').click();
      await page.getByText('custom.status').waitFor();
      expect(await page.locator('[data-report]').innerText()).toContain('1,234 calls');
      expect(await page.locator('[data-report]').innerText()).toContain('custom.reason');
      expect(await page.locator('[data-report]').innerText()).toContain('custom_finish');
      expect(await page.locator('[data-report]').innerText()).toContain(zhCN.provider + '<img>');
      expect(await page.locator('[data-report] img').count()).toBe(0);
      await page.locator('header [data-language]').selectOption('zh-CN');
      await page.getByText(zhCN.dispatchTrace).waitFor();
      expect(await page.locator('[data-report]').innerText()).toContain('custom.status');
      expect(await page.locator('[data-report]').innerText()).toContain('custom_finish');
      await page.locator('[data-page=costs]').click();
      await page.locator('[data-usage] article').first().waitFor();
      expect(await page.locator('[data-usage]').innerText()).toContain('1,234');
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  15000,
);

browserTest(
  'a success notice remains visible and changes language',
  async () => {
    const { page, context } = await newPage({ allowSave: true });
    try {
      await page.locator('[data-page=providers]').click();
      await page.locator('[data-add=providers]').first().click();
      await page.locator('dialog [name=id]').fill('new-provider');
      await page.locator('dialog [name=variable]').fill('SYNAX_KEY');
      await page.locator('dialog [type=submit]').click();
      await page.waitForFunction(() => document.querySelector('[data-msg]')?.textContent === 'Providers saved.');
      await page.locator('header [data-language]').selectOption('zh-CN');
      expect(await page.locator('[data-msg]').innerText()).toBe(zhCN.savedResource.replace('{label}', zhCN.providers));
    } finally {
      await context.close();
    }
  },
  15000,
);

browserTest(
  'saving a switched model dialog preserves the exact entered ID and name',
  async () => {
    const { page, context, modelWrites } = await newPage({ allowModelSave: true });
    try {
      await page.locator('[data-page=models]').click();
      await page.locator('[data-action=add]').click();
      await page.locator('dialog [name=id]').fill(zhCN.provider + '-model');
      await page.locator('dialog [name=name]').fill(zhCN.groups);
      await page.locator('dialog [data-language]').selectOption('zh-CN');
      await page.locator('dialog [type=submit]').click();
      await page.waitForFunction(() => !document.querySelector('dialog')?.open);
      expect(modelWrites[0].revision).toBe('r1');
      expect(modelWrites[0].models.at(-1)).toEqual({ id: zhCN.provider + '-model', name: zhCN.groups });
    } finally {
      await context.close();
    }
  },
  15000,
);
