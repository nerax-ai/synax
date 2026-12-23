import type { GatewayEvent, GatewayStatus, OperationResult } from '@synax-ai/sdk';

export type ServerOperationEntityKind = GatewayStatus['kind'] | 'config' | 'plugin';
export type ServerOperationPhase = NonNullable<GatewayEvent['operation']>['phase'];

export interface OperationRegistryOptions {
  record(event: GatewayEvent): void;
  sanitizeError?(error: unknown): string;
  now?(): number;
  terminalLimit?: number;
  terminalTtlMs?: number;
}

export type OperationCancelResult =
  | { status: 'accepted'; operationId: string }
  | { status: 'terminal'; operationId: string; result: OperationResult }
  | { status: 'not_found'; operationId: string };

export class OperationCancelledError extends Error {
  constructor(message = 'Operation cancelled') {
    super(message);
    this.name = 'AbortError';
  }
}

export class OperationRegistry {
  private readonly running = new Map<string, ServerOperation>();
  private readonly terminalResults = new Map<string, { result: OperationResult; expiresAt: number }>();
  private readonly terminalLimit: number;
  private readonly terminalTtlMs: number;
  private readonly record: OperationRegistryOptions['record'];
  private readonly sanitizeError: NonNullable<OperationRegistryOptions['sanitizeError']>;
  private readonly now: NonNullable<OperationRegistryOptions['now']>;

  constructor(options: OperationRegistryOptions) {
    this.record = options.record;
    this.sanitizeError = options.sanitizeError ?? ((error) => (error instanceof Error ? error.message : String(error)));
    this.now = options.now ?? Date.now;
    this.terminalLimit = options.terminalLimit ?? 4096;
    this.terminalTtlMs = options.terminalTtlMs ?? 60 * 60 * 1000;
    for (const n of [this.terminalLimit, this.terminalTtlMs]) {
      if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Invalid operation retention limit');
    }
  }

  create(
    entityKind: ServerOperationEntityKind,
    entityId: string,
    step: string,
    phase: ServerOperationPhase,
  ): ServerOperation {
    const operation = new ServerOperation({
      operationId: crypto.randomUUID(),
      entityKind,
      entityId,
      step,
      registry: this,
    });
    this.running.set(operation.operationId, operation);
    operation.emit(phase, 'running');
    return operation;
  }

  cancel(operationId: string, reason = 'Operation cancellation requested'): OperationCancelResult {
    const operation = this.running.get(operationId);
    if (!operation) {
      const terminal = this.getTerminalResult(operationId);
      return terminal ? { status: 'terminal', operationId, result: terminal } : { status: 'not_found', operationId };
    }
    this.appendCancelIntent(operationId, 'accepted', reason);
    operation.cancel(reason);
    return { status: 'accepted', operationId };
  }

  getTerminalResult(operationId: string): OperationResult | undefined {
    const now = this.now();
    this.prune(now);
    const entry = this.terminalResults.get(operationId);
    return entry && entry.expiresAt > now ? entry.result : undefined;
  }

  private prune(now: number): void {
    for (const [id, entry] of this.terminalResults) {
      if (entry.expiresAt > now && this.terminalResults.size <= this.terminalLimit) break;
      this.terminalResults.delete(id);
    }
  }

  finish(operation: ServerOperation, result: OperationResult): void {
    if (this.running.get(operation.operationId) === operation) {
      this.running.delete(operation.operationId);
    }
    const now = this.now();
    this.terminalResults.set(operation.operationId, { result, expiresAt: now + this.terminalTtlMs });
    this.prune(now);
  }

  append(event: GatewayEvent): void {
    this.record(event);
  }

  timestamp(): number {
    return this.now();
  }

  safeMessage(error: unknown): string {
    return this.sanitizeError(error);
  }

  private appendCancelIntent(operationId: string, result: OperationResult, reason: string): void {
    const message = this.safeMessage(reason);
    const operation = {
      entityKind: 'runtime' as const,
      entityId: 'operations',
      step: 'operation.cancel',
      phase: 'cancelled' as const,
      result,
      cancelSupported: true,
    };
    this.append({
      type: 'operation',
      operationId,
      timestamp: this.timestamp(),
      status: result === 'accepted' ? undefined : 'failure',
      errorMessage: result === 'accepted' ? undefined : message,
      operation,
    });
    this.append({
      type: 'operation:log',
      operationId,
      timestamp: this.timestamp(),
      log: { level: result === 'accepted' ? 'info' : 'warn', message },
      operation,
    });
  }
}

interface ServerOperationOptions {
  operationId: string;
  entityKind: ServerOperationEntityKind;
  entityId: string;
  step: string;
  registry: OperationRegistry;
}

export class ServerOperation {
  private readonly controller = new AbortController();
  private readonly registry: OperationRegistry;
  private readonly entityKind: ServerOperationEntityKind;
  private readonly entityId: string;
  private readonly step: string;
  private terminalResult?: OperationResult;
  private cancellationMessage = 'Operation cancelled';

  readonly operationId: string;

  constructor(options: ServerOperationOptions) {
    this.operationId = options.operationId;
    this.entityKind = options.entityKind;
    this.entityId = options.entityId;
    this.step = options.step;
    this.registry = options.registry;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get cancelled(): boolean {
    return this.controller.signal.aborted || this.terminalResult === 'cancelled';
  }

  emit(phase: ServerOperationPhase, result?: OperationResult, reason?: unknown): boolean {
    if (this.terminalResult) return false;
    const safeReason = reason === undefined ? undefined : this.registry.safeMessage(reason);
    const operation = {
      entityKind: this.entityKind,
      entityId: this.entityId,
      step: this.step,
      phase,
      result,
      cancelSupported: true,
    };
    this.registry.append({
      type: 'operation',
      operationId: this.operationId,
      timestamp: this.registry.timestamp(),
      status: result === 'success' ? 'success' : isFailureLikeResult(result) ? 'failure' : undefined,
      errorMessage: result === 'success' ? undefined : safeReason,
      operation,
    });
    if (safeReason) {
      this.registry.append({
        type: 'operation:log',
        operationId: this.operationId,
        timestamp: this.registry.timestamp(),
        log: { level: result === 'failure' ? 'error' : result === 'cancelled' ? 'warn' : 'info', message: safeReason },
        operation,
      });
    }
    if (isTerminalResult(result)) {
      this.terminalResult = result;
      this.registry.finish(this, result);
    }
    return true;
  }

  succeed(phase: ServerOperationPhase, message?: string): boolean {
    return this.emit(phase, 'success', message);
  }

  fail(phase: ServerOperationPhase, error: unknown): boolean {
    return this.emit(phase, 'failure', error);
  }

  cancel(reason = 'Operation cancellation requested'): void {
    if (this.terminalResult) return;
    this.cancellationMessage = this.registry.safeMessage(reason);
    this.controller.abort();
  }

  throwIfCancelled(): void {
    if (this.controller.signal.aborted || this.terminalResult === 'cancelled') {
      this.finishCancelled();
      throw new OperationCancelledError(this.cancellationMessage);
    }
  }

  finishCancelled(): void {
    this.emit('cancelled', 'cancelled', this.cancellationMessage);
  }
}

export function isOperationCancelled(error: unknown): boolean {
  return error instanceof OperationCancelledError || (error instanceof Error && error.name === 'AbortError');
}

function isTerminalResult(result: OperationResult | undefined): result is OperationResult {
  return (
    result === 'success' ||
    result === 'failure' ||
    result === 'cancelled' ||
    result === 'timeout' ||
    result === 'partial' ||
    result === 'unsupported'
  );
}

function isFailureLikeResult(result: OperationResult | undefined): boolean {
  return result === 'failure' || result === 'cancelled' || result === 'timeout' || result === 'partial' || result === 'unsupported';
}
