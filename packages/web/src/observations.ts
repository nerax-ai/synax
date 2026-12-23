import { language } from './i18n';
const t = language.t;
import { statusLabel } from './ui';
import { ServerError, type SynaxWebClient, type Diagnostics, type CostQuery, type CheckInput } from './api';

export const observationPanel = () => `
<section class="panel observations" aria-label="${t('diagnostics')}">
  <h2>${t('searchRequests')}</h2><p>${t('diagnosticsIntro')}</p>
  <form data-inspect>
    <select aria-label="${t('filterGroups')}" name="group"><option value="">${t('allGroups')}</option></select>
    <select aria-label="${t('filterOutput')}" name="output"><option value="">${t('allOutput')}</option><option value="tools">${t('onlyToolCalls')}</option></select>
    <input aria-label="${t('requestId')}" name="requestId" placeholder="${t('optionalRequestId')}" maxlength="512">
    <button class="primary" type="submit">${t('search')}</button>
    <button type="reset">${t('reset')}</button>
  </form>
  <p data-note role="status"></p>
  <div data-report></div>
</section>`;

const time = (at?: number | null) =>
  at == null ? t('unknown') : language.date(at, { dateStyle: 'short', timeStyle: 'medium' });
const formatNumber = (n?: number | null) => (n == null ? '—' : language.number(n, { maximumSignificantDigits: 21 }));
const ms = (n?: number) => (n === undefined ? '—' : language.number(n) + ' ms');
const label = (provider?: string, model?: string) => (provider && model ? provider + ' / ' + model : t('unknown'));
function element<K extends keyof HTMLElementTagNameMap>(tag: K, value?: string) {
  const el = document.createElement(tag);
  if (value !== undefined) el.textContent = value;
  return el;
}
function action(text: string, run: () => void) {
  const button = element('button', text);
  button.type = 'button';
  button.className = 'icon-button';
  button.onclick = run;
  return button;
}
type RequestRow = Diagnostics['requests'][number];
const protocols = new Map([
  ['openai.chat-completions', 'OpenAI Chat'],
  ['openai.responses', 'OpenAI Responses'],
  ['anthropic.messages', 'Anthropic Messages'],
]);
const finishes = new Map([
  ['stop', 'finishStop'],
  ['length', 'finishLength'],
  ['tool-calls', 'finishTools'],
  ['content-filter', 'finishFilter'],
  ['sensitive-content', 'finishSensitive'],
  ['error', 'finishError'],
  ['other', 'finishOther'],
]);

function tokens(u: RequestRow['usage']) {
  const count = (n?: number | null) => (n == null ? '—' : language.number(n));
  return [
    t('tokenInput', { value: count(u?.input) }),
    t('tokenOutput', { value: count(u?.output) }),
    t('tokenTotal', { value: count(u?.total) }),
    t('tokenCache', { read: count(u?.cacheRead), write: count(u?.cacheWrite) }),
    t('tokenReasoning', { value: count(u?.reasoning) }),
  ].join(' · ');
}

function toolLine(r: RequestRow) {
  const line = element('div');
  line.className = 'trace-tools';
  const calls = r.toolCalls;
  if (!calls) {
    line.textContent = t('toolsUnrecorded');
    return line;
  }
  line.append(element('strong', t('toolsCount', { count: language.number(calls.count) })));
  const counts = new Map<string, number>();
  for (const name of calls.names) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const [name, n] of counts) line.append(element('code', n > 1 ? name + ' × ' + formatNumber(n) : name));
  if (calls.count > calls.names.length)
    line.append(element('span', t('unnamedTools', { count: language.number(calls.count - calls.names.length) })));
  return line;
}

function traceRow(r: RequestRow, select: (id: string) => void) {
  const row = element('article');
  const heading = element('div');
  heading.className = 'trace-heading';
  const status = element('b', statusLabel(r.status));
  status.dataset.outcome = r.status;
  const reasonKey = finishes.get(r.finishReason ?? '');
  const reason = reasonKey ? t(reasonKey) : (r.finishReason ?? t('notRecorded'));
  const hasTools = r.toolCalls || r.finishReason === 'tool-calls';
  heading.append(status, element('strong', r.requested + ' → ' + label(r.provider, r.model)));
  if (r.validation) heading.append(element('span', t('modelValidation')));
  if (r.incomplete) heading.append(element('span', t('partialRecord')));
  if (!r.steps) {
    const open = action(t('detailsId', { id: r.id.slice(0, 8) }), () => select(r.id));
    open.title = r.id;
    open.className = 'trace-link';
    heading.append(open);
  }
  const protocol = r.protocol
    ? (protocols.get(r.protocol) ?? r.protocol)
    : r.validation
      ? t('internalCheck')
      : t('protocolUnrecorded');
  const mode = r.stream === undefined ? t('modeUnrecorded') : r.stream ? t('stream') : t('nonStream');
  const detail = element('div');
  detail.className = 'trace-meta';
  detail.append(
    element('time', time(r.at)),
    element('span', protocol + ' · ' + mode),
    element(
      'span',
      t('totalDuration', { value: ms(r.durationMs) }) +
        (r.stream || r.firstTokenMs != null ? ' · ' + t('firstOutput', { value: ms(r.firstTokenMs) }) : ''),
    ),
    element('span', t('callsFallbacks', { calls: formatNumber(r.attempts), fallbacks: formatNumber(r.fallbacks) })),
  );
  if (!hasTools || r.finishReason !== 'tool-calls') detail.append(element('span', t('finishReason', { reason })));
  row.append(heading, detail);
  if (hasTools) row.append(toolLine(r));
  if (!r.steps) return row;
  if (hasTools) row.append(element('span', t('toolsDisclaimer')));
  const modeName =
    r.executionMode === 'normalized'
      ? t('normalized')
      : r.executionMode === 'passthrough'
        ? t('passthrough')
        : t('notRecorded');
  row.append(
    element('hr'),
    element('code', t('requestId') + '  ' + r.id),
    element(
      'span',
      [
        t('dispatcherValue', { value: r.dispatcher ?? t('notRecorded') }),
        t('executionValue', { value: modeName }),
        t('finishReasonValue', { value: reason + (r.finishReason ? ' (' + r.finishReason + ')' : '') }),
        r.providerDurationMs != null && t('upstreamDuration', { value: ms(r.providerDurationMs) }),
      ]
        .filter(Boolean)
        .join(' · '),
    ),
    element('strong', t('responseTokens')),
    element('span', tokens(r.usage)),
    element('small', t('tokenDisclaimer')),
  );
  const list = element('ol');
  let called = 0;
  for (const step of r.steps) {
    const item = element('li');
    if (step.kind === 'called') called++;
    const kind = step.kind === 'called' && called > 1 ? t('fallbackCall') : statusLabel(step.kind);
    item.append(
      element('strong', kind + ' · ' + label(step.provider, step.model) + ' · ' + statusLabel(step.reason)),
      element(
        'span',
        [
          time(step.at),
          step.durationMs != null && t('duration', { value: ms(step.durationMs) }),
          step.firstTokenMs != null && t('firstOutput', { value: ms(step.firstTokenMs) }),
          step.providerDurationMs != null && t('upstreamDuration', { value: ms(step.providerDurationMs) }),
          step.finishReason &&
            (finishes.has(step.finishReason) ? t(finishes.get(step.finishReason)!) : step.finishReason),
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    );
    if (step.usage) item.append(element('span', 'Token · ' + tokens(step.usage)));
    list.append(item);
  }
  row.append(element('strong', t('dispatchTrace')), r.steps.length ? list : element('span', t('noDispatchSteps')));
  return row;
}

function results(
  report: HTMLElement,
  data: Diagnostics,
  select: (id: string) => void,
  older: (before: number) => void,
  client: SynaxWebClient,
  view: AbortSignal,
  tools: boolean,
  detail: boolean,
) {
  const rows = element('div');
  rows.className = 'traces';
  if (detail) report.append(action(t('backToList'), () => select('')));
  report.append(element('h3', detail ? t('requestDetails') : t('requestHistory')), rows);
  if (!data.requests.length)
    rows.append(element('p', detail ? t('requestNotFound') : tools ? t('noToolCalls') : t('noRequests')));
  for (const r of data.requests) rows.append(traceRow(r, select));
  if (data.next !== undefined) report.append(action(t('olderRequests'), () => older(data.next!)));
  const members = element('div');
  members.className = 'member-grid';
  report.append(element('h3', t('modelHealth')), element('p', t('healthHelp')), members);
  if (!data.members.length) members.append(element('p', t('noVisibleModels')));
  for (const m of data.members) {
    const card = element('article');
    const state = element('b', statusLabel(m.state));
    state.dataset.state = m.state;
    card.append(
      state,
      element('small', t('groupValue', { value: m.group })),
      element('strong', label(m.provider, m.model)),
    );
    if (m.until) card.append(element('span', t('cooldownUntil', { value: time(m.until) })));
    if (m.lastFailure)
      card.append(
        element(
          'span',
          t('consecutiveFailures', {
            reason: statusLabel(m.lastFailure),
            time: time(m.lastFailureAt),
            count: language.number(m.failures),
          }),
        ),
      );
    if (m.lastSuccessAt) card.append(element('span', t('lastSuccess', { value: time(m.lastSuccessAt) })));
    if (m.revision && m.model) card.append(checkControl(client, m, view, select));
    members.append(card);
  }
}

export function installObservations(
  root: HTMLElement,
  client: SynaxWebClient,
  initial = '',
  draft?: { group: string; output: string; requestId: string; dirty: boolean },
  usageDraft?: string[],
) {
  const form = root.querySelector<HTMLFormElement>('[data-inspect]');
  if (!form) return () => {};
  const group = form.querySelector<HTMLSelectElement>('[name=group]')!;
  const output = form.querySelector<HTMLSelectElement>('[name=output]')!;
  const id = form.querySelector('input')!;
  const note = root.querySelector<HTMLElement>('[data-note]')!;
  const report = root.querySelector<HTMLElement>('[data-report]')!;
  let version = 0;
  let view = new AbortController();
  let cursor: number | undefined;
  let pendingUsageDraft = usageDraft;
  function select(key: string) {
    id.value = key;
    void load(cursor);
    form?.scrollIntoView({ block: 'nearest' });
  }
  async function load(before?: number) {
    view.abort();
    view = new AbortController();
    const seq = ++version;
    form!.dataset.requestDirty = 'false';
    const filter = group.value;
    const requestId = id.value.trim() || undefined;
    const tools = output.value === 'tools' && !requestId;
    if (!requestId) cursor = before;
    output.disabled = !!requestId;
    report.replaceChildren();
    note.textContent = t('loadingRecords');
    try {
      const data = await client.getDiagnostics({
        group: filter || undefined,
        requestId,
        output: tools ? 'tools' : undefined,
        before: requestId ? undefined : before,
      });
      if (seq !== version) return;
      group.replaceChildren(new Option(t('allGroups'), ''), ...data.groups.map((g) => new Option(g, g)));
      group.value = filter;
      note.textContent =
        t('updated', { time: time(data.observedAt) }) +
        (data.coverage.isPartial ? t('droppedEvents', { count: language.number(data.coverage.droppedCount) }) : '');
      results(report, data, select, (next) => void load(next), client, view.signal, tools, !!requestId);
      if (!tools) {
        report.append(usagePanel(client, { group: filter || undefined, requestId }, select, pendingUsageDraft));
        pendingUsageDraft = undefined;
      }
    } catch (e) {
      if (seq !== version) return;
      report.replaceChildren();
      note.textContent =
        e instanceof ServerError && e.status === 403
          ? t('adminRequired')
          : e instanceof ServerError && e.status === 404
            ? t('diagnosticsUnsupported')
            : t('diagnosticsFailed');
    }
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    void load();
  };
  form.onreset = (e) => {
    e.preventDefault();
    output.value = group.value = id.value = '';
    void load();
  };
  output.onchange = group.onchange = () => {
    id.value = '';
    void load();
  };
  id.oninput = () => {
    form.dataset.requestDirty = 'true';
    output.disabled = !!id.value.trim();
    view.abort();
    version++;
    report.replaceChildren();
    note.textContent = t('searchRequestHint');
  };
  if (draft?.group) group.add(new Option(draft.group, draft.group));
  group.value = draft?.group ?? '';
  output.value = draft?.output ?? '';
  id.value = draft?.requestId ?? initial;
  output.disabled = !!id.value.trim();
  if (draft?.dirty) {
    form.dataset.requestDirty = 'true';
    note.textContent = t('searchRequestHint');
  } else void load();
  return () => {
    version++;
    view.abort();
  };
}

const usd = (value: number | null) =>
  value === null
    ? t('unknown')
    : language.number(Number(value.toPrecision(10)), { style: 'currency', currency: 'USD', maximumFractionDigits: 10 });
export function usagePanel(client: SynaxWebClient, filter: CostQuery, select: (id: string) => void, draft?: string[]) {
  const section = element('section');
  section.dataset.usage = '';
  section.innerHTML = `<h3>${t('usageDetails')}</h3>
 <p>${t('usageHelp')}</p>
 <form>
 <select aria-label="${t('aggregation')}"><option value="group">${t('byGroup')}</option><option value="request">${t('byRequest')}</option><option value="model">${t('byModel')}</option><option value="provider">${t('byProvider')}</option><option value="hour">${t('byHour')}</option></select>
 <select aria-label="${t('timeRange')}"><option value="">${t('allRetained')}</option><option value="1">${t('lastHour')}</option><option value="24">${t('last24Hours')}</option><option value="168">${t('last7Days')}</option></select>
 <select aria-label="${t('trafficType')}"><option value="business">${t('businessOnly')}</option><option value="validation">${t('validationOnly')}</option><option value="all">${t('allTraffic')}</option></select>
 <button class="icon-button">${t('queryCosts')}</button></form>`;
  const form = section.querySelector('form')!;
  const [by, window, traffic] = Array.from(form.querySelectorAll('select'));
  if (filter.requestId) {
    by.value = 'request';
    traffic.value = 'all';
  }
  if (draft?.length)
    [by, window, traffic].forEach((control, i) => {
      control.value = draft[i] ?? control.value;
    });
  const output = element('div');
  output.className = 'member-grid';
  output.setAttribute('aria-live', 'polite');
  section.append(output);
  let version = 0;
  form.onchange = () => {
    version++;
    output.replaceChildren();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const seq = ++version;
    output.textContent = t('status_loading');
    try {
      const to = Date.now() + 1;
      const report = await client.getCosts({
        ...filter,
        traffic: traffic.value as CostQuery['traffic'],
        by: by.value as CostQuery['by'],
        ...(window.value ? { from: to - Number(window.value) * 3600000, to } : {}),
      });
      if (seq !== version) return;
      output.replaceChildren();
      if (report.coverage.isPartial) output.append(element('p', t('olderRecordsUnavailable')));
      if (!report.rows.length) output.append(element('p', t('noUsage')));
      for (const row of report.rows) {
        const card = element('article');
        card.append(
          report.by === 'request' ? action(row.key, () => select(row.key)) : element('strong', row.key),
          element(
            'span',
            t('usageCounts', {
              requests: language.number(row.requests),
              calls: language.number(row.calls),
              partial: row.partial ? t('partialData') : '',
            }),
          ),
        );
        function quantities(
          item: Pick<
            typeof row,
            'estimatedUsd' | 'reportedUsd' | 'input' | 'regular' | 'cacheRead' | 'cacheWrite' | 'output' | 'reasoning'
          >,
        ) {
          card.append(
            element('strong', t('costTotals', { estimated: usd(item.estimatedUsd), reported: usd(item.reportedUsd) })),
            element(
              'span',
              t('usageInputBreakdown', {
                input: formatNumber(item.input),
                regular: formatNumber(item.regular),
                read: formatNumber(item.cacheRead),
                write: formatNumber(item.cacheWrite),
              }),
            ),
            element(
              'span',
              t('usageOutputBreakdown', { output: formatNumber(item.output), reasoning: formatNumber(item.reasoning) }),
            ),
          );
        }
        quantities(row);
        for (const l of row.lines ?? []) {
          card.append(
            element('hr'),
            element('strong', label(l.provider, l.model) + ' · ' + statusLabel(l.status)),
            element('span', statusLabel(l.quality) + ' · ' + l.basis),
          );
          const r = l.rate;
          if (r)
            card.append(
              element(
                'span',
                t('rateBreakdown', {
                  input: formatNumber(r.input),
                  read: formatNumber(r.cacheRead),
                  write: formatNumber(r.cacheWrite),
                  output: formatNumber(r.output),
                }),
              ),
            );
          quantities(l);
        }
        output.append(card);
      }
    } catch (error) {
      if (seq === version)
        output.textContent =
          error instanceof ServerError && error.status === 404 ? t('costUnsupported') : t('usageFailed');
    }
  };
  return section;
}

const outcomes: Record<string, string> = {
  configured: 'checkConfigured',
  unverified: 'checkUnverified',
  passed: 'checkPassed',
  unsupported: 'checkUnsupported',
  unavailable: 'checkUnavailable',
  stale: 'checkStale',
  cooling: 'checkCooling',
  invalid_response: 'checkInvalidResponse',
  busy: 'checkBusy',
  cancelled: 'checkCancelled',
  timeout: 'checkTimeout',
};
function checkControl(
  client: SynaxWebClient,
  m: Diagnostics['members'][number],
  view: AbortSignal,
  select: (id: string) => void,
) {
  const form = element('form');
  form.className = 'check-control';
  form.innerHTML = `<select aria-label="${t('checkKind')}">
 <option value="configuration">${t('checkConfiguration')}</option><option value="connection">${t('checkConnection')}</option>
 <option value="basic">${t('checkBasic')}</option><option value="stream">${t('checkStream')}</option>
 <option value="tools">${t('checkTools')}</option><option value="structured">${t('checkStructured')}</option>
 </select><button class="icon-button">${t('startCheck')}</button>`;
  const choice = form.querySelector('select')!;
  const preview = document.querySelector('[data-synax-app]')?.getAttribute('data-preview') === 'true';
  if (preview) {
    for (const option of Array.from(choice.options)) if (option.value !== 'configuration') option.disabled = true;
    choice.title = t('offlineCheckOnly');
  }
  const button = form.querySelector('button')!;
  const output = element('div');
  output.setAttribute('role', 'status');
  const { group, provider, model, revision } = m;
  let running: AbortController | undefined;
  const cancel = action(t('cancel'), () => running?.abort());
  cancel.hidden = true;
  form.append(cancel, output);
  choice.onchange = () => {
    output.replaceChildren();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (running || view.aborted || (preview && choice.value !== 'configuration')) return;
    const kind = choice.value as CheckInput['kind'];
    const active = kind !== 'configuration' && kind !== 'connection';
    if (
      active &&
      !window.confirm(
        t('confirmRealCheck', { group, provider, model: model ?? '', check: choice.selectedOptions[0].text }),
      )
    )
      return;
    running = new AbortController();
    choice.disabled = button.disabled = true;
    cancel.hidden = false;
    output.textContent = t('checking');
    try {
      const result = await client.checkMember(
        { group, provider, model, revision, kind, confirmed: active },
        AbortSignal.any([view, running.signal]),
      );
      if (view.aborted) return;
      output.textContent = Object.hasOwn(outcomes, result.status) ? t(outcomes[result.status]) : result.status;
      if (result.requestId) output.append(action(t('viewRequestDetails'), () => select(result.requestId!)));
    } catch (e) {
      output.textContent = running.signal.aborted
        ? t(outcomes.cancelled)
        : e instanceof ServerError && e.status === 404
          ? t('checkNotSupported')
          : t('checkFailed');
    } finally {
      running = undefined;
      choice.disabled = button.disabled = false;
      cancel.hidden = true;
    }
  };
  return form;
}
