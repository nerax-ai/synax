import { redactSecrets } from '@synax-ai/sdk';

export const ok = <T>(data: T) => ({ success: true, data });

export const err = <T = undefined>(message: string, data?: T) =>
  data === undefined ? { success: false, error: message } : { success: false, error: message, data };

export function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactSecrets(redactInlineSecrets(message));
}

export function redactInlineSecrets(message: string): string {
  return message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(
      /\b(api[-_]?key|authorization|auth[-_]?token|access[-_]?token|refresh[-_]?token|private[-_]?key|signing[-_]?key|secret|password|key)=\S+/gi,
      '$1=[REDACTED]',
    );
}
