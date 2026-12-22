import type { DomainEvent } from '../../../shared/domain/domain-event.ts';

/** `<area>.<entity>.<verb>`: at least two dot-separated lower snake case segments. */
const EVENT_TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
/** Dotted lower snake case identifier: consumer codes (`notifications.in_app`), aggregate types. */
const IDENTIFIER = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const MAX_TEXT = 200;
/** Upper bound of a serialized payload, also enforced by the database. */
export const MAX_PAYLOAD_BYTES = 16 * 1024;

export const CONSUMPTION_STATUSES = ['PENDING', 'PROCESSING', 'PROCESSED', 'FAILED'] as const;
export type ConsumptionStatus = (typeof CONSUMPTION_STATUSES)[number];

/** Error codes the platform itself records (consumers add their own). */
export const LEASE_EXPIRED = 'LEASE_EXPIRED';
export const UNHANDLED_ERROR = 'UNHANDLED_ERROR';
export const NO_CONSUMER = 'NO_CONSUMER';

export class InvalidDomainEventError extends Error {
  override readonly name = 'InvalidDomainEventError';
}

export function isValidEventType(value: string): boolean {
  return value.length <= MAX_TEXT && EVENT_TYPE.test(value);
}

export function isValidConsumerCode(value: string): boolean {
  return value.length <= MAX_TEXT && IDENTIFIER.test(value);
}

/** Error codes are short identifiers, never messages: anything else is recorded as unhandled. */
export function normalizeErrorCode(value: string): string {
  return /^[A-Z][A-Z0-9_]{0,99}$/.test(value) ? value : UNHANDLED_ERROR;
}

/**
 * Rejects an event that would be stored malformed. Producers build events in code, so a failure
 * here is a programming error and aborts the producer's transaction.
 */
export function assertValidDomainEvent(event: DomainEvent): void {
  const problems: string[] = [];
  if (!isValidEventType(event.type)) problems.push('type');
  if (!Number.isInteger(event.version) || event.version < 1) problems.push('version');
  if (event.aggregateType.length > MAX_TEXT || !IDENTIFIER.test(event.aggregateType)) {
    problems.push('aggregateType');
  }
  if (
    event.aggregateId !== null &&
    (!Number.isInteger(event.aggregateId) || event.aggregateId < 1)
  ) {
    problems.push('aggregateId');
  }
  if (event.idempotencyKey.trim() === '' || event.idempotencyKey.length > MAX_TEXT) {
    problems.push('idempotencyKey');
  }
  if (
    event.actorUserId !== null &&
    (!Number.isInteger(event.actorUserId) || event.actorUserId < 1)
  ) {
    problems.push('actorUserId');
  }
  const serialized = JSON.stringify(event.payload);
  if (new TextEncoder().encode(serialized).length > MAX_PAYLOAD_BYTES) problems.push('payload');
  if (problems.length > 0) {
    throw new InvalidDomainEventError(`Invalid domain event (${problems.join(', ')}).`);
  }
}

/**
 * Delay before the next attempt: exponential from `baseMs`, capped at `maxMs`, with "equal
 * jitter" (half fixed, half random) so failing consumers do not retry in lockstep.
 * `attempt` is the attempt that just failed, starting at 1; `random` returns [0, 1).
 */
export function retryDelayMs(
  attempt: number,
  policy: { readonly baseMs: number; readonly maxMs: number },
  random: () => number,
): number {
  const exponent = Math.min(Math.max(attempt - 1, 0), 30);
  const ceiling = Math.min(policy.maxMs, policy.baseMs * 2 ** exponent);
  const half = ceiling / 2;
  return Math.round(half + random() * half);
}
