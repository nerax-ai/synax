import { language } from './i18n';
import type { ProviderConfigView, GroupConfigView, EndpointConfigView } from './api';

export const protocols = [
  { id: 'chat', label: 'OpenAI · Chat Completions', name: 'openai-chat', url: 'https://api.openai.com/v1' },
  { id: 'responses', label: 'OpenAI · Responses', name: 'openai-responses', url: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic · Messages', name: 'anthropic', url: 'https://api.anthropic.com' },
];
export const routes = [
  {
    id: 'openai',
    get label() {
      return language.t('openaiRoute');
    },
    path: '/v1',
  },
  {
    id: 'anthropic',
    get label() {
      return language.t('anthropicRoute');
    },
    path: '/anthropic',
  },
];
export const resources = {
  providers: {
    get label() {
      return language.t('providers');
    },
    get add() {
      return language.t('addProvider');
    },
    get tip() {
      return language.t('providerTip');
    },
    get intro() {
      return language.t('providerIntro');
    },
  },
  groups: {
    get label() {
      return language.t('groups');
    },
    get add() {
      return language.t('addGroup');
    },
    get tip() {
      return language.t('groupTip');
    },
    get intro() {
      return language.t('groupIntro');
    },
  },
  endpoints: {
    get label() {
      return language.t('endpoints');
    },
    get add() {
      return language.t('addEndpoint');
    },
    get tip() {
      return language.t('endpointTip');
    },
    get intro() {
      return language.t('endpointIntro');
    },
  },
};
export type Kind = keyof typeof resources;
export const kinds = Object.keys(resources) as Kind[];
export interface Inventory {
  providers: ProviderConfigView[];
  groups: GroupConfigView[];
  endpoints: EndpointConfigView[];
}
export function nextStep(p: number, g: number, e: number) {
  return !p ? 'providers' : !g ? 'groups' : !e ? 'endpoints' : 'diagnostics';
}
function unique(raw: string, ids: string[]) {
  const id = raw.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) throw Error(language.t('invalidId'));
  if (ids.includes(id)) throw Error(language.t('duplicateId'));
  return id;
}
export function providerConfig(
  raw: string,
  protocol: string,
  address: string,
  variable: string,
  ids: string[],
): ProviderConfigView {
  const id = unique(raw, ids);
  const target = protocols.find((p) => p.id === protocol);
  if (!target) throw Error(language.t('selectProviderProtocol'));
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    throw Error(language.t('completeAddress'));
  }
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw Error(language.t('httpsAddress'));
  const name = variable.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /^sk_/i.test(name)) throw Error(language.t('envVariable'));
  return {
    id,
    use: '@synax-ai/provider-' + target.name + '/' + target.name,
    options: { baseURL: address.trim(), apiKey: { backend: 'env', name, revision: 'v1' } },
  };
}
export function groupConfig(
  raw: string,
  values: { provider: string; model: string }[],
  providers: string[],
  ids: string[],
): GroupConfigView {
  const id = unique(raw, ids);
  if (!values.length) throw Error(language.t('atLeastOneModel'));
  const seen = new Set<string>();
  const members = values.map(({ provider, model }) => {
    model = model.trim();
    if (!providers.includes(provider) || !model) throw Error(language.t('modelProviderRequired'));
    const key = JSON.stringify([provider, model]);
    if (seen.has(key)) throw Error(language.t('duplicateModel'));
    seen.add(key);
    return { provider, model };
  });
  return { id, members };
}
export function endpointConfig(protocol: string, path: string, current: EndpointConfigView[]): EndpointConfigView {
  if (!routes.some((r) => r.id === protocol)) throw Error(language.t('selectEndpointProtocol'));
  const basePath = path.trim().replace(/\/+$/, '');
  if (!/^(\/[a-zA-Z0-9_-]+)+$/.test(basePath) || /^\/(api|health)(\/|$)/i.test(basePath))
    throw Error(language.t('invalidPath'));
  const use = '@synax-ai/endpoint-' + protocol + '/' + protocol;
  if (current.some((e) => e.use === use || e.basePath?.replace(/\/+$/, '') === basePath))
    throw Error(language.t('duplicateEndpoint'));
  return { use, basePath };
}
