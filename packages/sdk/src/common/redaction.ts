const SECRET_KEY_PATTERN =
  /(?:^key$|api[-_]?key|private[-_]?key|signing[-_]?key|authorization|bearer|secret|password|credential|auth[-_]?token|(?:^|[-_])token(?:$|[-_])|access[-_]?token|refresh[-_]?token)/i;
const NON_SECRET_METRIC_KEY_PATTERN =
  /(?:^|[-_])(total|input|output|reasoning|cache[-_]?read|cache[-_]?write)[-_]?tokens?(?:$|[-_])|(?:^|[-_])first[-_]?token[-_]?ms$/i;
const SECRET_ASSIGNMENT_PATTERN =
  /\b(api[-_]?key|authorization|auth[-_]?token|access[-_]?token|refresh[-_]?token|private[-_]?key|signing[-_]?key|secret|password|key)=\S+/gi;
const INLINE_BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const INLINE_OPENAI_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{6,}\b/g;
const MASK = '[REDACTED]';

export function redactSecrets<T>(value: T): T {
  return redactValue(value, '') as T;
}

function redactValue(value: unknown, key: string): unknown {
  if (isSecretKey(key)) return MASK;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key));
  if (value && typeof value === 'object') {
    if (isSecretRef(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([entryKey, entryValue]) => [
          entryKey,
          entryKey === 'value' ? MASK : redactValue(entryValue, entryKey),
        ]),
      );
    }
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, redactValue(entryValue, entryKey)]),
    );
  }
  if (typeof value === 'string' && /^Bearer\s+/i.test(value)) return MASK;
  if (typeof value === 'string') {
    return value
      .replace(SECRET_ASSIGNMENT_PATTERN, (_match, key) => `${key}=${MASK}`)
      .replace(INLINE_BEARER_PATTERN, `Bearer ${MASK}`)
      .replace(INLINE_OPENAI_KEY_PATTERN, MASK);
  }
  return value;
}

function normalizeKey(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
}

function isSecretKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (NON_SECRET_METRIC_KEY_PATTERN.test(normalized)) return false;
  return SECRET_KEY_PATTERN.test(normalized);
}

function isSecretRef(value: object): boolean {
  const source = (value as { source?: unknown }).source;
  return source === 'env' || source === 'secret_source' || source === 'inline';
}
