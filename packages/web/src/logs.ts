import { language } from './i18n';
const t = language.t;
import type { OperationEvent } from './api';
import { icon, esc, statusLabel } from './ui';

const messages: Record<string, string> = {
  'Provider models updated': 'logMessage0',
  'Provider added': 'logMessage1',
  'Provider removed': 'logMessage2',
  'Provider updated': 'logMessage3',
  'Group added': 'logMessage4',
  'Group removed': 'logMessage5',
  'Group updated': 'logMessage6',
  'Endpoint added': 'logMessage7',
  'Endpoint removed': 'logMessage8',
};
function logMessage(message = '') {
  return Object.hasOwn(messages, message) ? t(messages[message]) : message;
}

function bucket(status: string) {
  if (['failure', 'partial', 'timeout', 'unsupported', 'error', 'warn', 'failed'].includes(status)) return 'error';
  if (['running', 'pending'].includes(status)) return 'progress';
  return status === 'success' ? 'success' : 'other';
}
function action(e: OperationEvent) {
  const op = e.operation;
  if (!op) return e.type === 'operation:log' ? t('systemLog') : statusLabel(e.type);
  const [kind, verb] = op.step.split('.');
  return kind === op.entityKind && ['add', 'update', 'remove'].includes(verb)
    ? t('actionFormat', { verb: statusLabel(verb), kind: statusLabel(kind) })
    : statusLabel(op.step);
}
// A single operation emits both state transitions and log messages.
// Keep cancellation separate and never combine anonymous events.
export function collect(events: OperationEvent[]) {
  const groups = new Map<string, OperationEvent[]>();
  events.forEach((e, i) => {
    const key = e.operationId ? JSON.stringify([e.operationId, e.operation?.step]) : String(i);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(e);
  });
  return Array.from(groups.values(), (items) => {
    const rank = (e: OperationEvent) => (!e.operation?.result ? 0 : bucket(e.operation.result) === 'progress' ? 1 : 2);
    items.sort((a, b) => a.timestamp - b.timestamp || rank(a) - rank(b) || Number(!!a.log) - Number(!!b.log));
    const last = items[items.length - 1];
    const status = last.operation?.result ?? last.log?.level ?? last.operation?.phase ?? 'unknown';
    const object = last.operation?.entityId ?? '—';
    const title = action(last);
    const search = [
      object,
      title,
      last.operationId,
      statusLabel(status),
      ...items.flatMap((e) => [e.log?.message, logMessage(e.log?.message)]),
    ]
      .join(' ')
      .toLowerCase();
    return { events: items, last, status, object, title, search };
  }).sort((a, b) => b.last.timestamp - a.last.timestamp);
}
type Row = ReturnType<typeof collect>[number];
export function filterRows(rows: Row[], term: string, kind: string) {
  const query = term.trim().toLowerCase();
  return rows.filter((row) => (kind === 'all' || bucket(row.status) === kind) && row.search.includes(query));
}
function time(e: OperationEvent) {
  const date = new Date(e.timestamp);
  if (Number.isNaN(date.getTime())) return '<time>—</time>';
  return `<time>${esc(language.date(date, { hour: '2-digit', minute: '2-digit', second: '2-digit' }))}<small>${esc(language.date(date))}</small></time>`;
}
function result(status: string) {
  return `<span class="outcome ${bucket(status)}">${esc(statusLabel(status))}</span>`;
}
export function logList(rows: Row[]) {
  if (!rows.length)
    return `<div class="empty"><strong>${t('noMatchingOperations')}</strong><button data-reset>${t('clearFilters')}</button></div>`;
  return (
    `<div class="columns" aria-hidden="true"><span>${t('timeLabel')}</span><span>${t('operationLabel')}</span><span>${t('objectLabel')}</span><span>${t('resultLabel')}</span></div>` +
    rows
      .map(
        ({ events, last, status, object, title }) => `<details class="entry"><summary class="columns">
 ${time(last)}<strong>${esc(title)}</strong><span class="object">${esc(object)}</span>${result(status)}${icon('right')}</summary>
 <div class="history">${last.operationId ? `<p>${t('operationLabel')} ID　${esc(last.operationId)}</p>` : ''}
 ${events.map((e) => `<div>${time(e)}<span>${esc(e.log ? logMessage(e.log.message) : [statusLabel(e.operation?.phase), statusLabel(e.operation?.result)].join(' · '))}</span></div>`).join('')}</div></details>`,
      )
      .join('')
  );
}
const receipt = `<svg class="receipt" viewBox="0 0 100 74" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
 <path stroke="#cecdc8" d="M4 53h92m-79 5h66M27 48h46l9 5H18z"/>
 <path fill="#f5f4f0" stroke="#a6a6a0" d="M33 51V17q0-8 8-8h27q7 0 7 8v4H63v30Z"/>
 <path fill="white" stroke="#41423f" stroke-width="1.5" d="M29 50V17q0-8 8-8h31q-7 0-7 8v33z"/>
 <path stroke="#b4b4ae" stroke-width="1.5" d="M36 28h18m-18 6h18m-18 6h11"/>
 <path stroke="currentColor" stroke-width="3" d="M37 19h7"/><path stroke="#41423f" stroke-width="2" d="M24 51h44"/>
 </svg>`;
function empty(events?: OperationEvent[]) {
  return events ? t('noOperations') : t('readOperationsFailed');
}
export function recent(events?: OperationEvent[]) {
  return `<section><div class="bar"><h2>${t('recentOperations')}</h2><a href="#logs">${t('logs')} ${icon('right')}</a></div>
 ${
   events?.length
     ? collect(events)
         .slice(0, 4)
         .map(
           (r) =>
             `<div class="recent">${time(r.last)}<div>${esc(r.title)}<p>${esc(r.object)}</p></div>${result(r.status)}</div>`,
         )
         .join('')
     : `<div class="quiet">${icon('logs')}${empty(events)}</div>`
 }</section>`;
}
export function showLogs(
  el: HTMLElement,
  events: OperationEvent[] | undefined,
  filter: { kind: string; term: string },
) {
  if (!events?.length) {
    el.innerHTML = `<section class="log-empty">${receipt}<h2>${empty(events)}</h2>${events ? `<p>${t('operationEmptyHelp')}</p><a href="#providers">${t('manageProviders')} ${icon('arrow')}</a>` : ''}</section>`;
    return;
  }
  const rows = collect(events);
  const filters = [
    ['all', t('all')],
    ['error', t('filterError')],
    ['progress', t('inProgress')],
    ['success', t('filterSuccess')],
  ];
  el.innerHTML = `<section><div class="filters"><div role="group" aria-label="${t('filterByResult')}">${filters.map(([key, label]) => `<button data-kind="${key}" aria-pressed="${key === 'all'}">${label}<small>${filterRows(rows, '', key).length}</small></button>`).join('')}</div>
 <label>${icon('search')}<input type="search" placeholder="${t('searchOperationFields')}" aria-label="${t('searchOperations')}"></label></div>
 <div data-list></div><p class="scope">${t('operationsScope', { count: events.length })}</p></section>`;
  const query = el.querySelector('input')!;
  const buttons = el.querySelectorAll<HTMLButtonElement>('[data-kind]');
  const list = el.querySelector<HTMLElement>('[data-list]')!;
  query.value = filter.term;
  function update() {
    buttons.forEach((btn) => btn.setAttribute('aria-pressed', String(btn.dataset.kind === filter.kind)));
    filter.term = query.value;
    list.innerHTML = logList(filterRows(rows, filter.term, filter.kind));
  }
  buttons.forEach(
    (btn) =>
      (btn.onclick = () => {
        filter.kind = btn.dataset.kind!;
        update();
      }),
  );
  query.oninput = update;
  list.onclick = (e) => {
    if ((e.target as Element).closest('[data-reset]')) {
      filter.kind = 'all';
      query.value = '';
      update();
      query.focus();
    }
  };
  update();
}
