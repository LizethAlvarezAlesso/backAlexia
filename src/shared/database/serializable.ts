import { setTimeout as sleep } from 'node:timers/promises';
import type { Database } from './postgres.ts';

/** Drizzle transaction handle of the shared database type. */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/** PostgreSQL error code (SQLSTATE) of an error or of any error in its `cause` chain. */
export function pgErrorCode(error: unknown): string | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** Serialization failure and deadlock: PostgreSQL rolled back and the work can simply rerun. */
export const RETRYABLE_TRANSACTION_ERRORS: ReadonlySet<string> = new Set(['40001', '40P01']);

export interface SerializableOptions {
  /** Total attempts, the first one included. */
  readonly attempts?: number;
  /** Upper bound of the random pause before a retry, in milliseconds. */
  readonly maxBackoffMs?: number;
}

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_MAX_BACKOFF_MS = 50;

/**
 * Runs `work` in a SERIALIZABLE transaction and reruns it (whole, from a fresh snapshot) when
 * PostgreSQL reports a serialization failure or a deadlock, up to `attempts` times with a short
 * random pause. Any other error, or the last retryable one, is rethrown for the caller to
 * translate. `work` must only touch the database: no external calls inside a transaction.
 */
export async function inSerializableTransaction<T>(
  db: Database,
  work: (tx: Transaction) => Promise<T>,
  options: SerializableOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const maxBackoff = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.transaction(work, { isolationLevel: 'serializable' });
    } catch (error) {
      const code = pgErrorCode(error);
      if (attempt >= attempts || code === undefined || !RETRYABLE_TRANSACTION_ERRORS.has(code)) {
        throw error;
      }
      await sleep(Math.floor(Math.random() * maxBackoff));
    }
  }
}

/**
 * SQLSTATEs raised by the database triggers of migration 0002 (structural integrity):
 * AL001 the change would leave no active global administrator; AL002 an assignment outside its
 * scope (protected role from a group, custom role of another group, permission outside the
 * group catalog); AL003 the code of a security group cannot change.
 */
export const LAST_GLOBAL_ADMINISTRATOR = 'AL001';
export const ASSIGNMENT_OUT_OF_SCOPE = 'AL002';
export const SECURITY_GROUP_CODE_IMMUTABLE = 'AL003';
/** Raised by migration 0006: platform events (events.outbox_events) are never updated. */
export const OUTBOX_EVENT_IMMUTABLE = 'AL004';
/** Raised by migration 0007: the code of a notification type never changes. */
export const NOTIFICATION_TYPE_CODE_IMMUTABLE = 'AL005';
