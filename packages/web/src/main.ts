import { language, pageLabels } from './i18n';
import { installModels } from './models';
import { SynaxWebClient, type AnalyticsSummaryResponse, type RuntimeStatusResponse } from './api';
import { resources, kinds, nextStep, type Kind, type Inventory } from './forms';
import { openEditor, resourceList } from './management';
import { observationPanel, installObservations, usagePanel } from './observations';
import { icon, mark, esc, statusLabel } from './ui';
import { recent, showLogs } from './logs';

type Page = keyof ReturnType<typeof pageLabels>;
type PageDraft = {
  diagnostics?: { group: string; output: string; requestId: string; dirty: boolean };
  usage?: string[];
  modelSearch?: string;
};
const link = (key: Page) =>
  `<a href="#${key}" data-page="${key}">${icon(key)}<span data-page-label="${key}"></span><span data-count="${key}"></span></a>`;
const root = typeof document !== 'undefined' ? document.querySelector<HTMLElement>('[data-synax-app]') : null;
if (root)
  startDashboard(
    root,
    new SynaxWebClient({ baseUrl: root.dataset.serverUrl ?? location.origin, authToken: root.dataset.authToken }),
  );

export function startDashboard(el: HTMLElement, client: SynaxWebClient) {
  const preview = el.dataset.preview === 'true';
  el.innerHTML = `<aside><a href="#home" class="brand">${mark}Synax</a><nav data-navigation>
 ${link('home')}<h3 data-configuration></h3>${link('providers')}${link('models')}${link('groups')}${link('endpoints')}<h3 data-monitoring></h3>${link('diagnostics')}${link('costs')}${link('logs')}
 </nav><div class="foot"><strong data-runtime></strong><span>Synax Server</span></div></aside>
 <main><div class="wrap"><header><div class="heading"><h1></h1>${preview ? '<span class="preview">' + icon('flask') + '<span data-preview-label></span></span>' : ''}</div>
 <div class="tools"><label><span data-language-label></span><select data-language><option value="en"></option><option value="zh-CN"></option></select></label><span data-live></span><button data-refresh>${icon('refresh')}<span data-refresh-label></span></button></div></header>
 <div role="status" data-msg></div><div data-view></div></div></main>
 <dialog aria-labelledby="editor-title"></dialog>`;
  const get = (selector: string) => el.querySelector<HTMLElement>(selector)!;
  const languagePicker = el.querySelector<HTMLSelectElement>('[data-language]')!;
  let lastNotice: (() => string) | undefined;
  function updateShell() {
    const pages = pageLabels();
    document.documentElement.lang = language.locale();
    document.title = language.t('consoleTitle');
    get('[data-navigation]').setAttribute('aria-label', language.t('navigation'));
    get('[data-configuration]').textContent = language.t('configuration');
    get('[data-monitoring]').textContent = language.t('monitoring');
    get('[data-language-label]').textContent = language.t('language');
    get('[data-refresh-label]').textContent = language.t('refresh');
    if (lastNotice) get('[data-msg]').textContent = lastNotice();
    const previewLabel = el.querySelector<HTMLElement>('[data-preview-label]');
    if (previewLabel) previewLabel.textContent = language.t('preview');
    languagePicker.options[0].text = language.t('english');
    languagePicker.options[1].text = language.t('chinese');
    languagePicker.value = language.locale();
    el.querySelectorAll<HTMLElement>('[data-page-label]').forEach((item) => {
      item.textContent = pages[item.dataset.pageLabel as Page];
    });
  }
  updateShell();
  const content = get('[data-view]');
  const dialog = el.querySelector('dialog')!;
  const refresh = el.querySelector<HTMLButtonElement>('[data-refresh]')!;
  const logFilter = { kind: 'all', term: '' };
  let selectedProvider = '';
  let page: Page = 'home';
  let version = 0,
    request = '';
  let clearView: () => void = () => {};
  let inventory: Inventory | undefined;
  const message = get('[data-msg]');
  async function render(draft?: PageDraft) {
    const seq = ++version;
    clearView();
    clearView = () => {};
    inventory = undefined;
    if (dialog.open) dialog.close();
    const hash = location.hash.slice(1);
    const pages = pageLabels();
    page = Object.hasOwn(pages, hash) ? (hash as Page) : 'home';
    get('h1').textContent = pages[page];
    el.querySelectorAll<HTMLAnchorElement>('[data-page]').forEach((a) =>
      a.setAttribute('aria-current', a.dataset.page === page ? 'page' : 'false'),
    );
    refresh.disabled = true;
    get('[data-live]').textContent = language.t('updating');
    content.innerHTML = `<div class="loading">${language.t('loadingConfiguration')}</div>`;
    try {
      const [status, providers, groups, endpoints, metrics, ops] = await Promise.all([
        client.getRuntimeStatus().catch(() => null),
        client.getProviders().catch(() => null),
        client.getGroups().catch(() => null),
        client.getEndpoints().catch(() => null),
        page === 'home' ? client.getAnalyticsSummary().catch(() => null) : null,
        page === 'home' || page === 'logs' ? client.getOperations({ limit: 50 }).catch(() => null) : null,
      ]);
      if (seq !== version) return;
      const state = status?.runtime;
      const runtime = get('[data-runtime]');
      runtime.textContent = state
        ? language.t('gatewayStatus', { status: statusLabel(state.display) })
        : language.t('statusUnknown');
      runtime.classList.toggle('online', state?.health === 'healthy');
      inventory = providers && groups && endpoints ? { providers, groups, endpoints } : undefined;
      for (const key of kinds)
        get('[data-count=' + key + ']').textContent = inventory ? String(inventory[key].length) : '';
      get('[data-count=models]').textContent = inventory
        ? String(inventory.providers.reduce((n, p) => n + (p.models?.length ?? 0), 0))
        : '';
      get('[data-live]').textContent = state
        ? language.t('updated', {
            time: language.date(new Date(), { hour: 'numeric', minute: '2-digit', second: '2-digit' }),
          })
        : language.t('connectionError');
      if (page === 'diagnostics') {
        content.innerHTML = observationPanel();
        clearView = installObservations(content, client, request, draft?.diagnostics, draft?.usage);
        request = '';
      } else if (page === 'costs') {
        content.innerHTML = '<section class="panel observations"></section>';
        const report = usagePanel(client, {}, (id) => {
          request = id;
          location.hash = 'diagnostics';
        });
        content.firstElementChild!.append(report);
        if (draft?.usage)
          report.querySelectorAll('select').forEach((select, i) => {
            select.value = draft.usage![i] ?? select.value;
          });
        report.querySelector('form')!.requestSubmit();
      } else if (page === 'logs') {
        showLogs(content, ops?.events, logFilter);
      } else if (!inventory) {
        content.innerHTML = `<section class="panel">${language.t('configReadFailed')}</section>`;
      } else if (page === 'models') {
        clearView = installModels(
          content,
          dialog,
          inventory,
          client,
          selectedProvider,
          (id) => {
            selectedProvider = id;
          },
          (text, translate) => {
            if (version !== seq) return;
            lastNotice = translate;
            message.textContent = text;
            void render();
          },
          preview,
          draft?.modelSearch,
        );
      } else if (page === 'home') {
        content.innerHTML = `<div class="overview">${guide(inventory)}${stats(metrics)}</div><div class="split">${runtimePanel(status)}${recent(ops?.events)}</div>`;
      } else {
        content.innerHTML = resourceList(page, inventory);
        const next = nextStep(inventory.providers.length, inventory.groups.length, inventory.endpoints.length);
        if (inventory[page].length && next !== page)
          content.insertAdjacentHTML(
            'beforeend',
            `<div class="next">${language.t('nextStep')} ${next === 'diagnostics' ? `<a href="#diagnostics">${language.t('checkModelConfig')} →</a>` : `<button data-add="${next}">${resources[next].add} →</button>`}</div>`,
          );
      }
    } catch {
      if (seq === version) content.textContent = language.t('displayFailed');
    } finally {
      if (seq === version) refresh.disabled = false;
    }
  }
  function navigate() {
    lastNotice = undefined;
    message.textContent = '';
    logFilter.kind = 'all';
    logFilter.term = '';
    window.scrollTo(0, 0);
    void render();
  }
  let dialogLocaleChanged = false;
  function captureDraft(): PageDraft {
    const form = content.querySelector<HTMLFormElement>('[data-inspect]');
    return {
      diagnostics: form
        ? {
            group: form.querySelector<HTMLSelectElement>('[name=group]')!.value,
            output: form.querySelector<HTMLSelectElement>('[name=output]')!.value,
            requestId: form.querySelector<HTMLInputElement>('[name=requestId]')!.value,
            dirty: form.dataset.requestDirty === 'true',
          }
        : undefined,
      usage: Array.from(content.querySelectorAll<HTMLSelectElement>('[data-usage] select'), (select) => select.value),
      modelSearch: content.querySelector<HTMLInputElement>('[data-local] input[type=search]')?.value,
    };
  }
  el.addEventListener('synax-locale', () => {
    updateShell();
    dialogLocaleChanged = true;
  });
  dialog.addEventListener('close', () => {
    if (dialogLocaleChanged) {
      dialogLocaleChanged = false;
      void render(captureDraft());
    }
  });
  languagePicker.onchange = () => {
    const draft = captureDraft();
    language.select(languagePicker.value);
    updateShell();
    void render(draft);
  };
  window.addEventListener('hashchange', navigate);
  refresh.onclick = () => {
    lastNotice = undefined;
    message.textContent = '';
    void render();
  };
  content.onclick = (e) => {
    const target = (e.target as Element).closest<HTMLElement>('[data-model-provider]');
    if (target) selectedProvider = target.dataset.modelProvider ?? '';
    const button = (e.target as Element).closest<HTMLButtonElement>('[data-add],[data-delete]');
    if (!button || !inventory || dialog.open) return;
    const kind = (button.dataset.add ?? page) as Kind;
    openEditor(
      dialog,
      kind,
      inventory,
      client,
      preview,
      (text, translate) => {
        lastNotice = translate;
        if (kind === 'providers' && button.dataset.delete === undefined)
          selectedProvider = dialog.querySelector<HTMLInputElement>('[name=id]')?.value.trim() ?? '';
        message.textContent = text;
        window.scrollTo(0, 0);
        void render();
      },
      button.dataset.delete === undefined ? undefined : Number(button.dataset.delete),
    );
  };
  void render();
}

export function guide(inv: Inventory) {
  const next = nextStep(inv.providers.length, inv.groups.length, inv.endpoints.length);
  const count = kinds.filter((k) => inv[k].length).length;
  const t = language.t;
  return `<section class="guide">
 <div class="bar"><h2>${t(count === 3 ? 'configuration' : 'gettingStarted')}</h2><span class="index">${count} / 3</span></div>
 <div class="steps">${kinds.map((k, i) => `<a href="#${k}" class="${inv[k].length ? 'done' : k === next ? 'current' : ''}"><b>${inv[k].length ? icon('check') : '0' + (i + 1)}</b><div><strong>${resources[k].label}</strong><p>${inv[k].length ? t('configuredCount', { count: language.number(inv[k].length) }) : resources[k].tip}</p></div>${icon('right')}</a>`).join('')}</div>
 ${next === 'diagnostics' ? `<a class="primary" href="#diagnostics">${t('checkModelConfig')} ${icon('arrow')}</a><p class="scope">${t('restartAndCheck')}</p>` : `<button class="primary" data-add="${next}">${icon('plus')}${resources[next].add}</button>`}${next === 'groups' ? `<a class="pick-link" href="#models">${t('selectProviderModels')} →</a>` : ''}</section>`;
}
function stats(m: AnalyticsSummaryResponse | null) {
  const t = language.t;
  if (!m) return `<section class="panel">${t('statisticsFailed')}</section>`;
  const percent = (n: number) =>
    m.requestCount ? language.number(n, { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '—';
  const ms = (n?: number | null) => (!m.requestCount || n == null ? '—' : language.number(Math.round(n)) + ' ms');
  return `<section class="stats"><div class="bar"><h2>${t('callOverview')}</h2><a href="#costs">${t('costs')} ${icon('right')}</a></div>
 <div class="metrics">${[
   ['diagnostics', t('requestCount'), language.number(m.requestCount)],
   ['check', t('successRate'), percent(m.successRate)],
   ['time', t('averageResponse'), ms(m.responseLatency?.averageMs)],
   ['token', t('tokenUsage'), language.number(m.tokenTotal)],
 ]
   .map(([key, label, value]) => `<div><span>${icon(key)}${label}</span><strong>${esc(value)}</strong></div>`)
   .join('')}</div>
 <details><summary>${t('detailedMetrics')}</summary><p>${t('retainedEvents')} ${m.coverage?.isPartial ? t('eventsDropped') : ''}</p>
 <p>${t('metricsDetail', { rpm: language.number(m.rpm, { minimumFractionDigits: 2, maximumFractionDigits: 2 }), tpm: language.number(m.tpm, { minimumFractionDigits: 2, maximumFractionDigits: 2 }), concurrency: language.number(m.currentConcurrency), failure: percent(m.failureRate), first: ms(m.firstTokenLatency?.averageMs) })}</p>
 <p>${t('usageQuality')}: ${Object.entries(m.usageQuality ?? {})
   .map(([k, v]) => esc(statusLabel(k)) + ' ' + esc(v))
   .join(' · ')}</p></details></section>`;
}
function runtimePanel(s: RuntimeStatusResponse | null) {
  const entries = [...(s?.providers ?? []), ...(s?.groups ?? []), ...(s?.dispatchers ?? [])].filter(
    (x) => x.display !== 'removed',
  );
  return `<section><div class="bar"><h2>${language.t('runtimeStatus')}</h2><a href="#diagnostics">${language.t('diagnostics')} ${icon('right')}</a></div>
 ${entries.map((x) => `<div class="line"><strong>${esc(statusLabel(x.kind))} · ${esc(x.id)}</strong><span>${esc(statusLabel(x.display))} / ${esc(statusLabel(x.health))}</span>${x.reason ? `<p>${esc(x.reason)}</p>` : ''}</div>`).join('') || `<div class="quiet">${icon('providers')}${s ? language.t('addForRuntime') : language.t('runtimeUnavailable')}</div>`}</section>`;
}
