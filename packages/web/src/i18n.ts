import { en } from './locales/en';
import { zhCN } from './locales/zh-CN';

type Locale = 'en' | 'zh-CN';
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;
type Messages = Record<string, string>;
type Catalog = Record<Locale, Messages>;
const storageKey = 'synax.console.locale';
const defaultCatalog: Catalog = { en, 'zh-CN': zhCN };
const supported = (value: string | null): Locale => (value === 'zh-CN' ? 'zh-CN' : 'en');

export function createI18n(storage?: Storage, catalog: Catalog = defaultCatalog) {
  let selected: Locale = 'en';
  try {
    selected = supported(storage?.getItem(storageKey) ?? null);
  } catch {
    /* Storage may be unavailable. */
  }
  return {
    locale: () => selected,
    select(value: string) {
      selected = supported(value);
      try {
        storage?.setItem(storageKey, selected);
      } catch {
        /* Keep the selection for this session. */
      }
    },
    t(key: string, values: Record<string, string | number> = {}) {
      const message = Object.hasOwn(catalog[selected], key)
        ? catalog[selected][key]
        : Object.hasOwn(catalog.en, key)
          ? catalog.en[key]
          : en.status_unavailable;
      return message.replace(/\{(\w+)\}/g, (match, name: string) =>
        Object.hasOwn(values, name) ? String(values[name]) : match,
      );
    },
    number: (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat(selected, options).format(value),
    date: (value: Date | number, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(selected, options).format(value),
  };
}

function browserStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

export const language = createI18n(browserStorage());

export function pageLabels() {
  return {
    home: language.t('home'),
    providers: language.t('providers'),
    models: language.t('models'),
    groups: language.t('groups'),
    endpoints: language.t('endpoints'),
    diagnostics: language.t('diagnostics'),
    costs: language.t('costs'),
    logs: language.t('logs'),
  };
}
