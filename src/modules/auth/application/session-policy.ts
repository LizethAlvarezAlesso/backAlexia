export interface SessionTimeouts {
  readonly idleTimeoutMinutes: number;
  readonly absoluteTimeoutHours: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Activity is written at most this often, so reads do not turn every request into a write. */
export const ACTIVITY_WRITE_INTERVAL_MS = MINUTE_MS;

/** Sliding expiry: `now + idle`, but never past `createdAt + absolute`. */
export function nextExpiry(timeouts: SessionTimeouts, createdAt: Date, now: Date): Date {
  const idleLimit = now.getTime() + timeouts.idleTimeoutMinutes * MINUTE_MS;
  const absoluteLimit = createdAt.getTime() + timeouts.absoluteTimeoutHours * HOUR_MS;
  return new Date(Math.min(idleLimit, absoluteLimit));
}
