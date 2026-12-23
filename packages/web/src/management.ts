import { dialogLanguage } from './dialog-language';
import { language } from './i18n';
const t = language.t;
import { ServerError, type SynaxWebClient } from './api';
import {
  type Inventory,
  type Kind,
  resources,
  protocols,
  routes,
  providerConfig,
  groupConfig,
  endpointConfig,
} from './forms';
import { esc, icon } from './ui';

function options(values: { id: string; label: string }[]) {
  return values.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
}
export function resourceList(kind: Kind, all: Inventory) {
  const { label, intro } = resources[kind];
  const rows =
    kind === 'providers'
      ? all.providers.map((p) => [
          p.id,
          protocols.find((v) => p.use.endsWith('/' + v.name))?.label ?? p.use,
          String(p.options?.baseURL ?? '')
            .split(/[?#]/)[0]
            .replace(/\/\/.*@/, '//'),
        ])
      : kind === 'groups'
        ? all.groups.map((g) => [
            g.id,
            t('modelCount', { count: language.number(g.members.length) }),
            g.members.map((m) => m.provider + ' / ' + (m.model ?? m.alias ?? t('defaultModel'))).join(', '),
          ])
        : all.endpoints.map((e) => [
            e.use,
            routes.find((r) => e.use.endsWith('/' + r.id))?.label ?? e.use,
            e.basePath ?? t('defaultPath'),
          ]);
  const needsProvider = kind === 'groups' && !all.providers.length;
  const action = needsProvider ? 'providers' : kind;
  const add = `<button class="primary" data-add="${action}">${icon('plus')}${resources[action].add}</button>`;
  if (!rows.length)
    return `<section class="empty resource-start">${icon(kind)}<h2>${t('emptyResources', { label })}</h2>
    <p>${needsProvider ? t('providerFirst') : intro}</p>${add}</section>`;
  return `<section class="panel"><div class="bar resource-head"><p>${intro}</p>${add}</div>
 ${rows
   .map(
     ([id, name, desc], i) => `<div class="resource"><span class="tile">${icon(kind)}</span>
 <div><strong>${esc(kind === 'endpoints' ? name : id)}</strong><p>${esc(kind === 'endpoints' ? desc : [name, desc].filter(Boolean).join(' · '))}</p></div>
 ${kind === 'providers' ? `<a href="#models" class="pick-link" data-model-provider="${esc(id)}">${t('modelManagement')} (${all.providers[i].models?.length ?? 0})</a>` : ''}
 <button class="danger" data-delete="${i}">${icon('trash')}${t('delete')}</button></div>`,
   )
   .join('')}
 </section>`;
}

function fields(kind: Kind, preview: boolean) {
  const key = (hint: string) =>
    `<label>${t('resourceId', { label: resources[kind].label })}<input name="id" required maxlength="64" placeholder="${t('example', { value: hint })}" autocomplete="off"></label>`;
  if (kind === 'providers')
    return `${key('openai-main')}<label>${t('serviceProtocol')}<select name="protocol">${options(protocols)}</select></label>
 <label>${t('serviceAddress')}<input name="address" type="url" required value="${protocols[0].url}" ${preview ? 'readonly' : ''}></label>
 <label>${t('secretVariable')}<input name="variable" required autocomplete="off" ${preview ? 'value="SYNAX_PREVIEW_KEY" readonly' : `placeholder="${t('example', { value: 'SYNAX_OPENAI_API_KEY' })}"`}></label>
 <p class="hint">${preview ? t('providerPreviewHint') : t('providerHint')}</p>`;
  if (kind === 'groups')
    return `${key('coding')}<p class="hint">${preview ? t('groupPreviewHint') : t('groupHint')}</p>
 <div class="bar"><h3>${t('groupModels')}</h3><button type="button" data-member>${icon('plus')}${t('addModel')}</button></div><div data-members></div>`;
  return `<label>${t('applicationProtocol')}<select name="protocol">${options(routes)}</select></label>
 <label>${t('endpointPath')}<input name="address" required value="/v1"></label><p class="hint">${t('endpointHint')}</p>`;
}
function errorMessage(e: unknown) {
  if (e instanceof ServerError) {
    if (e.status === 403 || e.status === 401) return t('adminRequired');
    if (e.status === 409) return t('configConflict');
    if (/unavailable|contribution/i.test(e.message)) return t('pluginUnavailable');
    if (/secret|credential|variable/i.test(e.message)) return t('secretUnavailable');
    if (/dns|timed out|timeout/i.test(e.message)) return t('addressTimeout');
    return t('saveFailed');
  }
  return t('unclearResult');
}
export function openEditor(
  dialog: HTMLDialogElement,
  kind: Kind,
  data: Inventory,
  client: SynaxWebClient,
  preview: boolean,
  done: (msg: string, translate?: () => string) => void,
  remove?: number,
) {
  const deleting = remove !== undefined;
  const id = deleting ? (kind === 'endpoints' ? data.endpoints[remove].use : data[kind][remove].id) : '';
  const dependencies =
    kind === 'providers' && deleting ? data.groups.filter((g) => g.members.some((m) => m.provider === id)) : [];
  const blocked = dependencies.length > 0;
  const message = blocked
    ? t('removeDependencies', { groups: dependencies.map((g) => g.id).join(', ') })
    : t('deleteWarning');
  const title = deleting
    ? blocked
      ? t('cannotDelete')
      : t('deleteResource', { label: resources[kind].label })
    : resources[kind].add;
  dialog.innerHTML = `<form><div class="bar"><h2 id="editor-title">${title}</h2><button type="button" aria-label="${t('close')}" data-dismiss>${icon('close')}</button></div>
 ${deleting ? `<strong>${esc(id)}</strong><p>${esc(message)}</p>` : fields(kind, preview)}
 <div role="alert"></div><footer><button type="button" data-dismiss>${t('cancel')}</button>${blocked ? '' : `<button type="submit" class="${deleting ? 'destructive' : 'primary'}">${deleting ? t('confirmDelete') : t('saveResource', { label: resources[kind].label })}</button>`}</footer></form>`;
  const form = dialog.querySelector('form')!;
  const alert = form.querySelector<HTMLElement>('[role=alert]')!;
  const ids = (k: 'groups' | 'providers') => data[k].map((item) => item.id);
  const idField = form.querySelector<HTMLInputElement>('[name=id]');
  if (preview && idField) {
    const base = kind === 'providers' ? 'openai-main' : 'coding';
    const used = ids(kind === 'providers' ? 'providers' : 'groups');
    let suggestion = base;
    for (let i = 2; used.includes(suggestion); i++) suggestion = base + '-' + i;
    idField.value = suggestion;
  }
  const protocol = form.querySelector('select');
  if (protocol && kind !== 'groups')
    protocol.onchange = () => {
      const input = form.querySelector<HTMLInputElement>('[name=address]')!;
      const presets = kind === 'endpoints' ? routes.map((r) => r.path) : protocols.map((p) => p.url);
      if (!input.value || presets.includes(input.value)) input.value = presets[protocol.selectedIndex];
    };
  const rows = form.querySelector<HTMLElement>('[data-members]');
  if (rows) {
    let serial = 0;
    const add = () => {
      const row = document.createElement('div');
      row.className = 'member';
      row.innerHTML = `<label>${t('provider')}<select name="provider" required>${options(data.providers.map((p) => ({ id: p.id, label: p.id })))}</select></label><label>${t('modelId')}<input name="model" required placeholder="${t('exampleModel')}"></label><button aria-label="${t('removeModel')}" type="button">${icon('close')}</button>`;
      const provider = row.querySelector('select')!;
      const field = row.querySelector('input')!;
      const picks = document.createElement('datalist');
      const note = document.createElement('small');
      note.className = 'model-spec';
      picks.id = 'models-' + ++serial;
      field.setAttribute('list', picks.id);
      field.autocomplete = 'off';
      row.append(picks, note);
      const populate = () => {
        const choices = data.providers.find((p) => p.id === provider.value)?.models ?? [];
        picks.innerHTML = choices.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
        field.placeholder = choices.length ? t('selectOrEnterId') : t('enterModelId');
        field.oninput = () => {
          const item = choices.find((m) => m.id === field.value.trim());
          note.textContent = item
            ? t('modelContext', {
                name: item.name,
                context: item.limits?.context ?? t('unknown'),
                output: item.limits?.output ?? t('unknown'),
              })
            : choices.length
              ? t('localModelHint')
              : t('noLocalModelHint');
        };
        field.dispatchEvent(new Event('input'));
      };
      provider.onchange = () => {
        field.value = '';
        populate();
      };
      populate();
      if (preview && !picks.children.length) {
        const used = Array.from(rows.querySelectorAll<HTMLInputElement>('[name=model]'), (input) => input.value);
        row.querySelector<HTMLInputElement>('[name=model]')!.value =
          ['gpt-5.4', 'gpt-5.3-flash'].find((v) => !used.includes(v)) ?? '';
      }
      rows.append(row);
      const update = () => {
        const first = rows.querySelector('button');
        if (first) first.hidden = rows.children.length === 1;
      };
      update();
      row.querySelector('button')!.onclick = () => {
        row.remove();
        update();
      };
    };
    add();
    form.querySelector<HTMLButtonElement>('[data-member]')!.onclick = add;
  }
  let pending = false;
  dialog.oncancel = (e) => {
    if (pending) e.preventDefault();
  };
  form.querySelectorAll<HTMLButtonElement>('[data-dismiss]').forEach((btn) => (btn.onclick = () => dialog.close()));
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (pending || blocked) return;
    const fd = new FormData(form);
    const field = (key: string) => String(fd.get(key) ?? '');
    let run: () => Promise<unknown>;
    try {
      if (deleting)
        run = () =>
          kind === 'providers'
            ? client.deleteProvider(id)
            : kind === 'groups'
              ? client.deleteGroup(id)
              : client.deleteEndpoint(id);
      else if (kind === 'providers') {
        const config = providerConfig(
          field('id'),
          field('protocol'),
          field('address'),
          field('variable'),
          ids('providers'),
        );
        run = () => client.createProvider(config);
      } else if (kind === 'groups') {
        const models = fd.getAll('model');
        const config = groupConfig(
          field('id'),
          fd.getAll('provider').map((v, i) => ({ provider: String(v), model: String(models[i]) })),
          ids('providers'),
          ids('groups'),
        );
        run = () => client.createGroup(config);
      } else {
        const config = endpointConfig(field('protocol'), field('address'), data.endpoints);
        run = () => client.createEndpoint(config);
      }
    } catch (e) {
      alert.textContent = (e as Error).message;
      return;
    }
    pending = true;
    const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
    const text = submit.textContent;
    submit.textContent = t('processing');
    alert.textContent = '';
    const controls = form.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>(
      'button,input,select',
    );
    controls.forEach((c) => (c.disabled = true));
    try {
      await run();
      dialog.close();
      const notice = () => t(deleting ? 'deletedResource' : kind === 'endpoints' ? 'savedEndpoint' : 'savedResource', { label: resources[kind].label });
      done(notice(), notice);
    } catch (e) {
      alert.textContent = errorMessage(e);
    } finally {
      pending = false;
      controls.forEach((c) => (c.disabled = false));
      submit.textContent = text;
    }
  };
  dialogLanguage(dialog, () => openEditor(dialog, kind, data, client, preview, done, remove));
  if (!dialog.open) {
    dialog.showModal();
    idField?.select();
  }
}
