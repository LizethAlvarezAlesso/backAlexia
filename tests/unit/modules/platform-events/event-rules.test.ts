import { describe, expect, it } from 'vitest';
import {
  assertValidDomainEvent,
  InvalidDomainEventError,
  isValidConsumerCode,
  isValidEventType,
  MAX_PAYLOAD_BYTES,
  normalizeErrorCode,
  retryDelayMs,
  UNHANDLED_ERROR,
} from '../../../../src/modules/platform-events/domain/event-rules.ts';
import type { DomainEvent } from '../../../../src/shared/domain/domain-event.ts';

const event = (overrides: Partial<DomainEvent> = {}): DomainEvent => ({
  type: 'iam.user_roles.changed',
  version: 1,
  aggregateType: 'auth.user',
  aggregateId: 7,
  idempotencyKey: 'iam.user_roles.changed:41',
  payload: { userId: 7 },
  actorUserId: 1,
  requestId: null,
  ...overrides,
});

describe('event and consumer identifiers', () => {
  it('accepts dotted lower snake case event types with at least two segments', () => {
    expect(isValidEventType('iam.user_roles.changed')).toBe(true);
    expect(isValidEventType('report.completed')).toBe(true);
    expect(isValidEventType('report')).toBe(false);
    expect(isValidEventType('Iam.User.Changed')).toBe(false);
    expect(isValidEventType('iam..changed')).toBe(false);
    expect(isValidEventType(`a.${'b'.repeat(200)}`)).toBe(false);
  });

  it('accepts consumer codes with one or more segments', () => {
    expect(isValidConsumerCode('notifications.in_app')).toBe(true);
    expect(isValidConsumerCode('audit')).toBe(true);
    expect(isValidConsumerCode('notifications.')).toBe(false);
    expect(isValidConsumerCode('1audit')).toBe(false);
  });

  it('keeps only code-shaped error codes, never messages', () => {
    expect(normalizeErrorCode('RECIPIENT_NOT_FOUND')).toBe('RECIPIENT_NOT_FOUND');
    expect(normalizeErrorCode('connection refused at 10.0.0.1')).toBe(UNHANDLED_ERROR);
    expect(normalizeErrorCode('')).toBe(UNHANDLED_ERROR);
  });
});

describe('assertValidDomainEvent', () => {
  it('accepts a well-formed event', () => {
    expect(() => {
      assertValidDomainEvent(event());
    }).not.toThrow();
    expect(() => {
      assertValidDomainEvent(event({ aggregateId: null, actorUserId: null }));
    }).not.toThrow();
  });

  it.each([
    ['type', { type: 'changed' }],
    ['version', { version: 0 }],
    ['aggregateType', { aggregateType: 'Auth User' }],
    ['aggregateId', { aggregateId: -1 }],
    ['idempotencyKey', { idempotencyKey: '  ' }],
    ['actorUserId', { actorUserId: 1.5 }],
    ['payload', { payload: { blob: 'x'.repeat(MAX_PAYLOAD_BYTES) } }],
  ] as const)('rejects an invalid %s', (field, overrides) => {
    expect(() => {
      assertValidDomainEvent(event(overrides));
    }).toThrow(new InvalidDomainEventError(`Invalid domain event (${field}).`));
  });
});

describe('retryDelayMs', () => {
  const policy = { baseMs: 1_000, maxMs: 60_000 };

  it('grows exponentially with equal jitter', () => {
    expect(retryDelayMs(1, policy, () => 0)).toBe(500);
    expect(retryDelayMs(1, policy, () => 0.999_999)).toBe(1_000);
    expect(retryDelayMs(3, policy, () => 0)).toBe(2_000);
    expect(retryDelayMs(3, policy, () => 0.5)).toBe(3_000);
  });

  it('never exceeds the ceiling, even for absurd attempt numbers', () => {
    expect(retryDelayMs(50, policy, () => 0.999_999)).toBe(60_000);
    expect(retryDelayMs(0, policy, () => 0)).toBe(500);
  });
});
