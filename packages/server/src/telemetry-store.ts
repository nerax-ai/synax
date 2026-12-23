import type { GatewayEvent, GatewayEventType } from '@synax-ai/sdk';

export interface TelemetryCoverage {
  oldestAvailableAt: number | null;
  newestAvailableAt: number | null;
  droppedCount: number;
  isPartial: boolean;
}

export interface TelemetryQuery {
  cursor?: string;
  since?: number;
  limit?: number;
  type?: GatewayEventType;
  requestId?: string;
  groupId?: string;
  providerId?: string;
  operationId?: string;
}

export interface TelemetryQueryResult {
  events: GatewayEvent[];
  nextCursor?: string;
  coverage: TelemetryCoverage;
}

export interface RequestTelemetryDetail {
  requestId: string;
  events: GatewayEvent[];
  attempts: Record<string, GatewayEvent[]>;
  coverage: TelemetryCoverage;
}

export interface TelemetryStoreOptions {
  maxEvents?: number;
}

export type TelemetryEventPredicate = (event: GatewayEvent) => boolean;

export class InMemoryTelemetryStore {
  private readonly maxEvents: number;
  private readonly events: Array<GatewayEvent | undefined>;
  private start = 0;
  private count = 0;
  private droppedCount = 0;
  private sequence = 0;

  constructor(options: TelemetryStoreOptions = {}) {
    this.maxEvents = normalizeMaxEvents(options.maxEvents);
    this.events = new Array(this.maxEvents);
  }

  getMaxEvents(): number {
    return this.maxEvents;
  }

  append(event: GatewayEvent): GatewayEvent {
    const stored: GatewayEvent = {
      ...event,
      eventId: event.eventId ?? crypto.randomUUID(),
      // Producer sequences are local to each gateway. The store owns the shared cursor.
      sequence: ++this.sequence,
    };
    if (this.count < this.maxEvents) {
      this.events[(this.start + this.count) % this.maxEvents] = stored;
      this.count++;
    } else {
      this.events[this.start] = stored;
      this.start = (this.start + 1) % this.maxEvents;
      this.droppedCount++;
    }
    return stored;
  }

  query(query: TelemetryQuery = {}, predicate?: TelemetryEventPredicate): TelemetryQueryResult {
    const snapshot = this.snapshot();
    const limit = clampLimit(query.limit, this.maxEvents);
    const cursorSequence = parseCursor(query.cursor);
    const ascending = cursorSequence !== undefined || query.since !== undefined;
    const partialFromCursor =
      cursorSequence !== undefined && snapshot.length > 0 && (snapshot[0].sequence ?? 0) > cursorSequence + 1;

    let events = snapshot.filter((event) => matchesQuery(event, query, cursorSequence));
    if (predicate) events = events.filter(predicate);
    if (!ascending) events.reverse();
    const sliced = events.slice(0, limit);
    const nextCursor =
      sliced.length > 0
        ? String(ascending ? (sliced[sliced.length - 1].sequence ?? '') : (sliced[0].sequence ?? ''))
        : query.cursor;

    return {
      events: sliced,
      nextCursor,
      coverage: this.coverage(partialFromCursor),
    };
  }

  getRequest(requestId: string): RequestTelemetryDetail {
    const result = this.query({ requestId, limit: this.maxEvents });
    const attempts: Record<string, GatewayEvent[]> = {};
    for (const event of result.events) {
      if (!event.attemptId) continue;
      attempts[event.attemptId] ??= [];
      attempts[event.attemptId].push(event);
    }
    return { requestId, events: result.events, attempts, coverage: result.coverage };
  }

  purge(before?: number): number {
    const previous = this.count;
    const retained = before === undefined ? [] : this.snapshot().filter((event) => event.timestamp >= before);
    this.reset(retained);
    const removed = previous - this.count;
    this.droppedCount += removed;
    return removed;
  }

  coverage(extraPartial = false): TelemetryCoverage {
    const oldest = this.count > 0 ? this.events[this.start] : undefined;
    const newest = this.count > 0 ? this.events[(this.start + this.count - 1) % this.maxEvents] : undefined;
    return {
      oldestAvailableAt: oldest?.timestamp ?? null,
      newestAvailableAt: newest?.timestamp ?? null,
      droppedCount: this.droppedCount,
      isPartial: extraPartial || this.droppedCount > 0,
    };
  }

  private snapshot(): GatewayEvent[] {
    const snapshot: GatewayEvent[] = [];
    for (let i = 0; i < this.count; i++) {
      const event = this.events[(this.start + i) % this.maxEvents];
      if (event) snapshot.push(event);
    }
    return snapshot;
  }

  private reset(events: GatewayEvent[]): void {
    this.events.fill(undefined);
    this.start = 0;
    this.count = 0;
    for (const event of events.slice(-this.maxEvents)) {
      this.events[this.count] = event;
      this.count++;
    }
  }
}

function matchesQuery(event: GatewayEvent, query: TelemetryQuery, cursorSequence: number | undefined): boolean {
  if (cursorSequence !== undefined && (event.sequence ?? 0) <= cursorSequence) return false;
  if (query.since !== undefined && event.timestamp < query.since) return false;
  if (query.type && event.type !== query.type) return false;
  if (query.requestId && event.requestId !== query.requestId) return false;
  if (query.groupId && event.groupId !== query.groupId) return false;
  if (query.providerId && event.resolvedProvider !== query.providerId) return false;
  if (query.operationId && event.operationId !== query.operationId) return false;
  return true;
}

function parseCursor(cursor: string | undefined): number | undefined {
  if (!cursor) return undefined;
  const parsed = Number(cursor);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function clampLimit(limit: number | undefined, maxEvents: number): number {
  if (!limit || !Number.isFinite(limit)) return Math.min(100, maxEvents);
  return Math.min(Math.max(Math.floor(limit), 1), maxEvents);
}

function normalizeMaxEvents(maxEvents: number | undefined): number {
  if (!Number.isFinite(maxEvents) || maxEvents === undefined || maxEvents <= 0) return 1000;
  return Math.max(1, Math.floor(maxEvents));
}
