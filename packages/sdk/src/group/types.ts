import type { JsonObject } from '@nerax-ai/plugin';

export interface GroupMemberConfig {
  /** Provider instance ID to use */
  provider: string;
  /** Stable public member ID used by group/model precision routing */
  id?: string;
  /** Explicit public alias used by group/model precision routing */
  alias?: string;
  /** Default model when client requests only the group ID */
  default?: string;
  /** Limit to specific model; this member only handles requests for this model */
  model?: string;
  /** Additional model metadata surfaced in catalogs and recorder events */
  metadata?: JsonObject;
  /** Scheduler options (e.g., priority, weight) */
  options?: JsonObject;
}

export interface GroupConfig {
  id: string;
  name?: string;
  /** Dispatcher plugin to use, defaults to 'default' (sequential failover) */
  use?: string;
  options?: JsonObject;
  members: GroupMemberConfig[];
}
