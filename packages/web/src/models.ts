import { dialogLanguage } from './dialog-language';
import { language } from './i18n';
import type { LanguageModel as Model, LanguageModelModality as Mode } from '@synax-ai/sdk';
import { ServerError, type SynaxWebClient, type ModelSnapshot } from './api';
import type { Inventory } from './forms';
import { esc, icon } from './ui';

const capKeys = {
  tools: 'capTools',
  streaming: 'capStreaming',
  reasoning: 'capReasoning',
  jsonSchema: 'capSchema',
  temperature: 'capTemperature',
  attachment: 'capAttachment',
} as const;
const flags = Object.keys(capKeys) as (keyof typeof capKeys)[];
const modeKeys: Record<Mode, string> = {
  text: 'modeText',
  image: 'modeImage',
  audio: 'modeAudio',
  video: 'modeVideo',
  pdf: 'modePdf',
  file: 'modeFile',
};
const priceKeys = { input: 'input', outputPrice: 'output', cacheRead: 'cacheRead', cacheWrite: 'cacheWrite' };
const t = language.t;

// An ID-only upstream entry must not erase a local display name or any unknown fields.
export function mergeSelection(local: Model[], selected: Model[]) {
  const rows = new Map(local.map((m) => [m.id, m]));
  for (const item of selected) {
    const old = rows.get(item.id);
    const next = { ...old, ...item };
    if (old && item.name === item.id) next.name = old.name;
    if (item.limits) next.limits = { ...old?.limits, ...item.limits };
    if (item.capabilities) next.capabilities = { ...old?.capabilities, ...item.capabilities };
    if (item.modalities) next.modalities = { ...old?.modalities, ...item.modalities };
    if (item.cost) next.cost = { ...old?.cost, ...item.cost };
    rows.set(item.id, next);
  }
  return Array.from(rows.values());
}
export function parseModel(data: FormData): Model {
  const value = (k: string) => String(data.get(k) ?? '').trim();
  const number = (k: string) => (value(k) === '' ? undefined : Number(value(k)));
  const id = value('id');
  if (!id) throw Error(language.t('modelIdRequired'));
  const row: Model = { id, name: value('name') || id };
  if (value('family')) row.family = value('family');
  if (value('ownedBy')) row.ownedBy = value('ownedBy');
  const context = number('context'),
    output = number('output');
  if (context !== undefined || output !== undefined) row.limits = { context, output };
  if (context !== undefined && output !== undefined && output > context) throw Error(language.t('modelOutputLimit'));
  for (const key of flags) if (value(key)) (row.capabilities ??= {})[key] = value(key) === 'true';
  const inputModes = data.getAll('inMode') as Mode[],
    outputModes = data.getAll('outMode') as Mode[];
  if (inputModes.length || outputModes.length) {
    if (row.capabilities?.attachment === false && inputModes.some((k) => k !== 'text'))
      throw Error(language.t('modelAttachmentRequired'));
    row.modalities = {};
    if (inputModes.length) row.modalities.input = inputModes;
    if (outputModes.length) row.modalities.output = outputModes;
  }
  const input = number('input'),
    price = number('outputPrice'),
    cacheRead = number('cacheRead'),
    cacheWrite = number('cacheWrite');
  if ([input, price, cacheRead, cacheWrite].some((n) => n !== undefined)) {
    if (input === undefined || price === undefined) throw Error(language.t('modelPriceRequired'));
    row.cost = { input, output: price, cacheRead, cacheWrite };
  }
  return row;
}
export function modelFields(m?: Model) {
  const number = (key: string, title: string, value?: number, price = false) =>
    `<label>${title}<input name="${key}" type="number" placeholder="${t('unknown')}" min="${price ? 0 : 1}" step="${price ? 'any' : 1}" value="${esc(value)}"></label>`;
  const options = (k: 'input' | 'output', name: string) =>
    (Object.keys(modeKeys) as Mode[])
      .map(
        (v) =>
          `<label><input type="checkbox" name="${name}" value="${v}" ${m?.modalities?.[k]?.includes(v) ? 'checked' : ''}>${t(modeKeys[v])}</label>`,
      )
      .join('');
  return `<div class="spec-grid">
 <label>${t('modelId')}<input name="id" value="${esc(m?.id)}" maxlength="256" required ${m ? 'readonly' : ''} placeholder="${t('modelUpstreamId')}"></label>
 <label>${t('modelDisplayName')}<input name="name" value="${esc(m?.name)}" maxlength="256" placeholder="${t('modelDefaultName')}"></label>
 <label>${t('modelFamily')}<input name="family" maxlength="256" value="${esc(m?.family)}" placeholder="${t('optional')}"></label>
 <label>${t('modelOrganization')}<input name="ownedBy" maxlength="256" value="${esc(m?.ownedBy)}" placeholder="${t('optional')}"></label>
 ${number('context', t('modelContextWindow'), m?.limits?.context)}
 ${number('output', t('modelMaxOutput'), m?.limits?.output)}</div>
 <details open><summary>${t('modelCapabilities')}</summary><div class="spec-grid">
 ${flags.map((k) => `<label>${t(capKeys[k])}<select name="${k}"><option value="">${t('unknown')}</option><option value="true" ${m?.capabilities?.[k] === true ? 'selected' : ''}>${t('supported')}</option><option value="false" ${m?.capabilities?.[k] === false ? 'selected' : ''}>${t('notSupported')}</option></select></label>`).join('')}</div></details>
 <details ${m?.modalities ? 'open' : ''}><summary>${t('modelModalities')}</summary>
 <fieldset><legend>${t('input')}</legend>${options('input', 'inMode')}</fieldset>
 <fieldset><legend>${t('output')}</legend>${options('output', 'outMode')}</fieldset></details>
 <details ${m?.cost ? 'open' : ''}><summary>${t('modelPricing')}</summary><div class="spec-grid">
 ${Object.entries(priceKeys)
   .map(([key, title]) =>
     number(
       key,
       t(title),
       m?.cost?.[key === 'outputPrice' ? 'output' : (key as keyof NonNullable<Model['cost']>)],
       true,
     ),
   )
   .join('')}</div>
 <p>${t('modelPricingHelp')}</p></details>`;
}
export function modelDescription(m: Model) {
  const attrs = flags
    .filter((k) => m.capabilities?.[k] !== undefined)
    .map((k) => (m.capabilities![k] ? t(capKeys[k]) : t('noCapability', { capability: t(capKeys[k]) })));
  const limit = (value?: number) => (value === undefined ? t('unknown') : language.number(value));
  return [
    t('contextValue', { value: limit(m.limits?.context) }),
    t('outputValue', { value: limit(m.limits?.output) }),
    ...attrs,
    m.ownedBy && t('organizationValue', { value: m.ownedBy }),
    m.family && t('familyValue', { value: m.family }),
    m.modalities?.input && t('inputValue', { value: m.modalities.input.map((k) => t(modeKeys[k])).join(', ') }),
    m.modalities?.output && t('outputModesValue', { value: m.modalities.output.map((k) => t(modeKeys[k])).join(', ') }),
    m.cost &&
      t('priceValue', {
        value: Object.entries(priceKeys)
          .map(([key, title]) => {
            const value = m.cost?.[key === 'outputPrice' ? 'output' : (key as keyof NonNullable<Model['cost']>)];
            return value == null ? '' : t(title) + ' ' + language.number(value, { maximumSignificantDigits: 21 });
          })
          .filter(Boolean)
          .join(', '),
      }),
  ]
    .filter(Boolean)
    .join(' · ');
}
function failure(error: unknown) {
  if (error instanceof ServerError) {
    if (error.message === 'model_in_use') return t('modelInUse');
    if (error.status === 409) return t('modelChanged');
    if (error.status === 403) return t('gatewayAdminRequired');
    if (error.status === 400) return t('modelInvalid');
  }
  return t('modelRequestFailed');
}
function editor(
  dialog: HTMLDialogElement,
  provider: string,
  snap: ModelSnapshot,
  mode: string,
  client: SynaxWebClient,
  done: (msg: string, translate?: () => string) => void,
  item?: Model,
  found: Model[] = [],
) {
  const importing = mode === 'discover',
    deleting = mode === 'remove';
  const title = importing
    ? t('chooseUpstreamModels')
    : deleting
      ? t('deleteLocalConfig')
      : item
        ? t('editLocalModel')
        : t('addModelManually');
  const candidates = found.map((m, i) => {
    const old = snap.models.find((x) => x.id === m.id);
    return `<label class="candidate"><input type="checkbox" name="pick" value="${i}"><span>${esc(m.id)} ${old ? `<em>${t('alreadyLocal')}</em>` : ''}<small>${esc(m.name)} · ${esc(modelDescription(m))}</small>${old ? `<small>${t('localLabel')}: ${esc(old.name)} · ${esc(modelDescription(old))}</small>` : ''}</span></label>`;
  });
  dialog.innerHTML = `<form class="spec-form">
 <div class="bar"><h2 id="editor-title">${title}</h2><button type="button" aria-label="${t('close')}" data-dismiss>${icon('close')}</button></div>
 <p>${t('provider')} ${esc(provider)}${importing ? ' · ' + t('importHelp') : ''}</p>
 ${
   importing
     ? `<input type="search" aria-label="${t('searchUpstream', { count: language.number(found.length) })}" placeholder="${t('searchUpstream', { count: language.number(found.length) })}" autocomplete="off"><div class="picks">${candidates.join('')}<p hidden>${t('noMatchingModels')}</p></div>`
     : deleting
       ? `<p>${t('confirmDeleteModel', { id: esc(item!.id) })}</p>`
       : modelFields(item)
 }
 <div role="alert"></div><footer><button type="button" data-dismiss>${t('cancel')}</button><button class="${deleting ? 'destructive' : 'primary'}" type="submit">${importing ? t('importSelected') : deleting ? t('confirmDelete') : t('saveModel')}</button></footer></form>`;
  const form = dialog.querySelector('form')!;
  const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
  const alert = form.querySelector<HTMLElement>('[role=alert]')!;
  let pending = false;
  dialog.oncancel = (e) => {
    if (pending) e.preventDefault();
  };
  form.querySelectorAll<HTMLButtonElement>('[data-dismiss]').forEach((btn) => (btn.onclick = () => dialog.close()));
  if (importing) {
    const q = form.querySelector<HTMLInputElement>('[type=search]')!;
    const choices = form.querySelectorAll<HTMLElement>('.candidate');
    q.oninput = () => {
      const query = q.value.trim().toLowerCase();
      let shown = 0;
      choices.forEach((row, i) => {
        row.hidden = ![found[i].id, found[i].name].join(' ').toLowerCase().includes(query);
        if (!row.hidden) shown++;
      });
      form.querySelector<HTMLElement>('.picks p')!.hidden = !!shown;
    };
    submit.disabled = true;
    form.onchange = () => {
      const count = form.querySelectorAll('[name=pick]:checked').length;
      submit.disabled = !count;
      submit.textContent = t('importSelectedCount', { count: language.number(count) });
    };
  }
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (pending) return;
    alert.textContent = '';
    const data = new FormData(form);
    let models = snap.models;
    try {
      if (importing) {
        const picks = data.getAll('pick').map((i) => found[Number(i)]);
        if (!picks.length) return;
        const changed = picks.filter((m) => models.some((x) => x.id === m.id));
        if (
          changed.length &&
          !confirm(
            t('confirmImportOverwrite', {
              count: language.number(changed.length),
              models: changed
                .slice(0, 5)
                .map((x) => x.id)
                .join(', '),
            }),
          )
        )
          return;
        models = mergeSelection(models, picks);
      } else if (deleting) models = models.filter((m) => m.id !== item!.id);
      else {
        const row = parseModel(data);
        if (item?.type) row.type = item.type;
        if (!item && models.some((m) => m.id === row.id)) throw Error(language.t('modelDuplicate'));
        models = item ? models.map((m) => (m.id === item.id ? row : m)) : [...models, row];
      }
    } catch (err) {
      alert.textContent = (err as Error).message;
      return;
    }
    pending = true;
    const controls = form.querySelectorAll<HTMLInputElement>('input,button,select');
    controls.forEach((b) => (b.disabled = true));
    try {
      await client.saveProviderModels(provider, { revision: snap.revision, models });
      if (!form.isConnected) return;
      dialog.close();
      const notice = () => deleting ? t('deletedLocalModel') : t('savedProviderModels', { provider });
      done(notice(), notice);
    } catch (err) {
      alert.textContent = failure(err);
    } finally {
      pending = false;
      controls.forEach((b) => (b.disabled = false));
    }
  };
  dialogLanguage(dialog, () => editor(dialog, provider, snap, mode, client, done, item, found));
  if (!dialog.open) dialog.showModal();
}

export function installModels(
  el: HTMLElement,
  dialog: HTMLDialogElement,
  inv: Inventory,
  client: SynaxWebClient,
  preferred: string,
  select: (id: string) => void,
  done: (text: string, translate?: () => string) => void,
  preview: boolean,
  search = '',
) {
  if (!inv.providers.length) {
    el.innerHTML = `<section class="empty resource-start">${icon('models')}<h2>${language.t('addProviderFirst')}</h2><p>${language.t('modelProviderEmpty')}</p><button data-add="providers" class="primary">${icon('plus')}${language.t('addProvider')}</button></section>`;
    return () => {};
  }
  el.innerHTML = `<section>
 <div class="inventory-tools"><label>${t('provider')}<select aria-label="${t('selectProvider')}">${inv.providers.map((p) => `<option value="${esc(p.id)}" ${p.id === preferred ? 'selected' : ''}>${esc(p.id)}</option>`).join('')}</select></label>
 <button data-action="discover">${icon('refresh')}${t('chooseUpstream')}</button><button data-action="add" class="primary">${icon('plus')}${t('manualAdd')}</button></div>
 <p class="scope">${preview ? t('offlineModelHint') : t('upstreamModelHint')}</p>
 <p role="status" data-info></p><div data-local></div></section>`;
  const pane = el.querySelector('section')!;
  const picker = pane.querySelector('select')!;
  const list = pane.querySelector<HTMLElement>('[data-local]')!;
  const info = pane.querySelector<HTMLElement>('[data-info]')!;
  const action = pane.querySelector<HTMLButtonElement>('[data-action=discover]')!;
  const manual = pane.querySelector<HTMLButtonElement>('[data-action=add]')!;
  let current: ModelSnapshot | undefined;
  let stop = new AbortController();
  async function load() {
    stop.abort();
    stop = new AbortController();
    const { signal } = stop;
    const id = picker.value;
    select(id);
    current = undefined;
    action.disabled = manual.disabled = true;
    info.textContent = t('loadingLocalModels');
    list.inert = false;
    list.innerHTML = '';
    try {
      const snap = await client.readProviderModels(id);
      if (signal.aborted) return;
      current = snap;
      info.textContent = '';
      action.disabled = manual.disabled = false;
      list.innerHTML = snap.models.length
        ? `<div class="bar"><h2>${t('localModels')} <small>${language.number(snap.models.length)}</small></h2><input type="search" placeholder="${t('searchModelId')}" aria-label="${t('searchLocalModels')}"></div>
       ${snap.models
         .map((m, i) => {
           const groups = inv.groups.filter((g) =>
             g.members.some((x) => x.provider === id && (x.model ?? x.default) === m.id),
           );
           return `<div class="model-line"><div><strong>${esc(m.name)}</strong>${m.name !== m.id ? `<code>${esc(m.id)}</code>` : ''}<p>${esc(modelDescription(m))}</p><small>${groups.length ? t('usedByGroups', { groups: esc(groups.map((g) => g.id).join(', ')) }) : t('noModelGroups')}</small></div>
         <button data-action="edit" data-row="${i}">${t('edit')}</button><button class="danger" data-action="remove" data-row="${i}">${t('delete')}</button></div>`;
         })
         .join(
           '',
         )}<p hidden>${t('noMatchingModels')}</p><div class="next"><a href="#groups">${t('configureGroups')} →</a></div>`
        : `<div class="empty">${icon('models')}<h2>${t('noSavedModels')}</h2><p>${t('noSavedModelsHelp')}</p></div>`;
      const q = list.querySelector('input');
      if (q) {
        q.value = search;
        q.oninput = () => {
          let count = 0;
          list.querySelectorAll<HTMLElement>('.model-line').forEach((row, i) => {
            const m = snap.models[i];
            row.hidden = !(m.id + ' ' + m.name).toLowerCase().includes(q.value.trim().toLowerCase());
            if (!row.hidden) count++;
          });
          list.querySelector<HTMLElement>(':scope>p')!.hidden = count > 0;
        };
        q.oninput(new Event('input'));
      }
    } catch {
      if (!signal.aborted) info.textContent = t('localModelsFailed');
    }
  }
  picker.onchange = () => void load();
  pane.onclick = async (e) => {
    const button = (e.target as Element).closest<HTMLButtonElement>('[data-action]');
    if (!button || !current || dialog.open) return;
    const mode = button.dataset.action!;
    const id = picker.value;
    const { signal } = stop;
    const item = current.models[Number(button.dataset.row)];
    if (
      mode === 'remove' &&
      inv.groups.some((g) => g.members.some((x) => x.provider === id && (x.model ?? x.default) === item.id))
    ) {
      info.textContent = t('removeModelReferences', { id: item.id });
      return;
    }
    info.textContent = '';
    let found: Model[] = [];
    if (mode === 'discover') {
      if (preview) {
        info.textContent = t('offlineManualAdd');
        return;
      }
      info.textContent = t('loadingUpstream');
      action.disabled = manual.disabled = list.inert = true;
      try {
        found = await client.discoverProviderModels(id, signal);
        if (signal.aborted || dialog.open) return;
        info.textContent = found.length ? '' : t('noUpstreamModels');
        if (!found.length) return;
      } catch {
        if (!signal.aborted) info.textContent = t('upstreamModelsFailed');
        return;
      } finally {
        if (!signal.aborted) action.disabled = manual.disabled = list.inert = false;
      }
    }
    editor(dialog, id, current, mode, client, done, item, found);
  };
  void load();
  return () => stop.abort();
}
