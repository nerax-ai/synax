import { language } from './i18n';
const paths: Record<string, string> = {
  home: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  providers: 'M5 5h14a2 2 0 0 1 2 2v3H3V7a2 2 0 0 1 2-2ZM3 14h18v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM7 7.5h.3M7 16.5h.3',
  models: 'm12 2 9 5v10l-9 5-9-5V7l9-5ZM3 7l9 5 9-5m-9 5v10M8 5l9 5',
  groups: 'm12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5',
  endpoints: 'M8 8V3m8 5V3M6 8h12v3a6 6 0 0 1-12 0ZM12 17v4',
  diagnostics: 'M2 12h5l3-8 4 16 3-8h5',
  costs: 'M3 20h18M6 16v-5m6 5V4m6 12V8',
  logs: 'M5 3h14v18H5zM9 8h6m-6 4h6m-6 4h3',
  plus: 'M5 12h14M12 5v14',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  right: 'm9 6 6 6-6 6',
  refresh: 'M20 10a8 8 0 0 0-14-4L3 9m0-5v5h5m-4 5a8 8 0 0 0 14 4l3-3m0 5v-5h-5',
  check: 'm5 12 4 4L19 6',
  close: 'm6 6 12 12M18 6 6 18',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0M16 16l5 5',
  flask: 'M9 3h6m-5 0v7l-6 9a1.5 1.5 0 0 0 1.3 2h13.4a1.5 1.5 0 0 0 1.3-2l-6-9V3M8 14h8',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  token: 'm12 2 9 5v10l-9 5-9-5V7Zm-9 5 9 5 9-5m-9 5v10',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
};
export function icon(key: string) {
  return (
    '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7" aria-hidden="true"><path d="' +
    paths[key] +
    '"/></svg>'
  );
}
export const mark =
  '<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><path fill="currentColor" d="M9 2H32L26 9H11L8 12H20L14 18H0V12ZM23 30H0L6 23H21L24 20H12L18 14H32V20Z"/></svg>';
export function esc(v: unknown) {
  return String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
const words = new Set([
  'running',
  'starting',
  'stopped',
  'idle',
  'active',
  'removed',
  'ready',
  'probing',
  'unobserved',
  'healthy',
  'failed',
  'unhealthy',
  'cooling',
  'unavailable',
  'degraded',
  'unknown',
  'disabled',
  'pending',
  'exact',
  'mapped',
  'estimated',
  'disputed',
  'incomplete',
  'provider',
  'group',
  'endpoint',
  'dispatcher',
  'runtime',
  'success',
  'succeeded',
  'completed',
  'timeout',
  'cancelled',
  'failure',
  'interrupted',
  'error',
  'skipped',
  'called',
  'not_called',
  'cooldown',
  'capacity',
  'capability',
  'language',
  'streaming',
  'tools',
  'structured_output',
  'reasoning',
  'temperature',
  'modality',
  'output_limit',
  'context_limit',
  'missing_model',
  'rejected',
  'upstream',
  'other',
  'rate_limit',
  'network',
  'configuration',
  'add',
  'update',
  'remove',
  'start',
  'stop',
  'removing',
  'reconfiguring',
  'unsupported',
  'accepted',
  'debug',
  'info',
  'warn',
  'operation',
  'models',
  'cancel',
  'stopping',
  'loading',
  'health-checking',
  'pending_restart',
  'partial',
]);
export function statusLabel(value?: string) {
  if (!value) return '—';
  const parts = value.split('.');
  return parts.every((part) => words.has(part)) ? parts.map((part) => language.t('status_' + part)).join(' · ') : value;
}
