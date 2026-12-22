import { describe, expect, it, vi } from 'vitest';
import { pushConfigIssues, toPushConfig, pushEnvSchema } from '../../../../src/config/push.ts';
import {
  createRegisterDevice,
  createUnregisterDevice,
} from '../../../../src/modules/notifications/application/device.use-cases.ts';
import { createNotificationEventConsumer } from '../../../../src/modules/notifications/application/notification-event-consumer.ts';
import type {
  ClaimedDelivery,
  DeliveryOutcome,
  DeviceRepository,
  PushDeliveryLog,
  PushDeliveryRepository,
  PushOutbox,
  PushProvider,
  PushResult,
} from '../../../../src/modules/notifications/application/ports/push-ports.ts';
import { createPushDelivery } from '../../../../src/modules/notifications/application/push-delivery.ts';
import { deviceLabel } from '../../../../src/modules/notifications/domain/push.ts';
import { classifyFcmError } from '../../../../src/modules/notifications/infrastructure/fcm-push-provider.ts';
import type { StoredEvent } from '../../../../src/modules/platform-events/index.ts';
import type { TransactionScope } from '../../../../src/shared/domain/domain-event.ts';

const NOW = new Date('2026-12-22T10:00:00.000Z');
const SETTINGS = {
  batchSize: 3,
  concurrency: 2,
  leaseMs: 60_000,
  maxAttempts: 3,
  retryBaseMs: 1_000,
  retryMaxMs: 60_000,
};

const delivery = (overrides: Partial<ClaimedDelivery> = {}): ClaimedDelivery => ({
  id: 1,
  notificationId: 10,
  sessionId: 5,
  token: 'token-1',
  title: 'Tus roles cambiaron',
  body: 'Roles vigentes: Lector.',
  attempts: 1,
  ...overrides,
});

function setup(
  claimed: ClaimedDelivery[],
  results: PushResult[] | Error,
  options: { open?: number[]; keepLease?: boolean } = {},
) {
  const outcomes: { id: number; outcome: DeliveryOutcome }[] = [];
  const deliveries = {
    recoverExpiredLeases: vi.fn(() => Promise.resolve(0)),
    claim: vi.fn(() => Promise.resolve(claimed)),
    complete: vi.fn((id: number, _token: string, outcome: DeliveryOutcome) => {
      outcomes.push({ id, outcome });
      return Promise.resolve(options.keepLease ?? true);
    }),
  } satisfies PushDeliveryRepository;
  const queue = Array.isArray(results) ? [...results] : [];
  const provider = {
    send: vi.fn(() =>
      results instanceof Error
        ? Promise.reject(results)
        : Promise.resolve(queue.shift() ?? { kind: 'sent' as const }),
    ),
  } satisfies PushProvider;
  const sessions = { activeSessionIds: vi.fn(() => Promise.resolve(options.open ?? [5])) };
  const log = { delivered: vi.fn(), deliveryFailed: vi.fn() } satisfies PushDeliveryLog;
  const job = createPushDelivery({
    deliveries,
    sessions,
    provider,
    settings: SETTINGS,
    clock: { now: () => NOW },
    random: () => 0,
    newLockToken: () => 'lock-1',
    log,
  });
  return { job, deliveries, provider, sessions, log, outcomes };
}

describe('push delivery job', () => {
  it('does nothing without due deliveries', async () => {
    const { job, provider, log } = setup([], []);
    expect(await job.runOnce()).toMatchObject({ claimed: 0, saturated: false });
    expect(provider.send).not.toHaveBeenCalled();
    expect(log.delivered).not.toHaveBeenCalled();
  });

  it('sends data messages and records each outcome under the lock token', async () => {
    const { job, provider, deliveries, outcomes } = setup(
      [delivery(), delivery({ id: 2, token: 'token-2' })],
      [],
    );
    expect(await job.runOnce()).toMatchObject({ claimed: 2, sent: 2, saturated: false });
    expect(deliveries.claim).toHaveBeenCalledWith({
      limit: 3,
      leaseMs: 60_000,
      lockToken: 'lock-1',
    });
    expect(provider.send).toHaveBeenCalledWith({
      token: 'token-1',
      notificationId: 10,
      title: 'Tus roles cambiaron',
      body: 'Roles vigentes: Lector.',
    });
    expect(outcomes.map((o) => o.outcome.kind)).toEqual(['sent', 'sent']);
  });

  it('never sends to a browser whose session ended', async () => {
    const { job, provider, outcomes } = setup(
      [delivery({ sessionId: 6 }), delivery({ id: 2, sessionId: null })],
      [],
      {
        open: [],
      },
    );
    expect(await job.runOnce()).toMatchObject({ discarded: 2, sent: 0 });
    expect(provider.send).not.toHaveBeenCalled();
    expect(outcomes[0]?.outcome).toEqual({
      kind: 'discarded',
      code: 'SESSION_ENDED',
      revokeDevice: false,
    });
  });

  it('retries with backoff, fails after the last attempt and revokes dead tokens', async () => {
    const { job, outcomes, log } = setup(
      [delivery(), delivery({ id: 2, attempts: 3 }), delivery({ id: 3 })],
      [
        { kind: 'retryable', code: 'SERVER_UNAVAILABLE' },
        { kind: 'retryable', code: 'SERVER_UNAVAILABLE' },
        { kind: 'invalid-token', code: 'REGISTRATION_TOKEN_NOT_REGISTERED' },
      ],
    );
    expect(await job.runOnce()).toMatchObject({
      retried: 1,
      failed: 1,
      discarded: 1,
      saturated: true,
    });
    expect(outcomes).toEqual([
      {
        id: 1,
        outcome: {
          kind: 'retry',
          code: 'SERVER_UNAVAILABLE',
          availableAt: new Date(NOW.getTime() + 500),
        },
      },
      { id: 2, outcome: { kind: 'failed', code: 'SERVER_UNAVAILABLE' } },
      { id: 3, outcome: { kind: 'discarded', code: 'TOKEN_INVALID', revokeDevice: true } },
    ]);
    expect(log.deliveryFailed).toHaveBeenCalledWith({
      deliveryId: 2,
      code: 'SERVER_UNAVAILABLE',
      attempt: 3,
    });
  });

  it('fails permanently on a rejection and retries an unclassified provider error', async () => {
    const rejected = setup([delivery()], [{ kind: 'rejected', code: 'INVALID_ARGUMENT' }]);
    expect(await rejected.job.runOnce()).toMatchObject({ failed: 1 });
    const thrown = setup([delivery()], new Error('socket hang up with secrets'));
    await thrown.job.runOnce();
    expect(thrown.outcomes[0]?.outcome).toMatchObject({ kind: 'retry', code: 'PROVIDER_ERROR' });
  });

  it('counts a lost lease instead of an outcome', async () => {
    const { job } = setup([delivery()], [], { keepLease: false });
    expect(await job.runOnce()).toMatchObject({ sent: 0, leaseLost: 1 });
  });
});

describe('FCM error classification', () => {
  it.each([
    [
      'messaging/registration-token-not-registered',
      'invalid-token',
      'REGISTRATION_TOKEN_NOT_REGISTERED',
    ],
    ['messaging/invalid-registration-token', 'invalid-token', 'INVALID_REGISTRATION_TOKEN'],
    ['messaging/invalid-argument', 'rejected', 'INVALID_ARGUMENT'],
    ['messaging/mismatched-credential', 'rejected', 'MISMATCHED_CREDENTIAL'],
    ['messaging/server-unavailable', 'retryable', 'SERVER_UNAVAILABLE'],
    ['messaging/message-rate-exceeded', 'retryable', 'MESSAGE_RATE_EXCEEDED'],
    ['messaging/something-new', 'retryable', 'PROVIDER_ERROR'],
  ])('%s → %s', (code, kind, mapped) => {
    expect(classifyFcmError({ code, message: 'token abc leaked?' })).toEqual({
      kind,
      code: mapped,
    });
  });

  it('treats anything without a code as a retryable provider error', () => {
    expect(classifyFcmError(new Error('boom'))).toEqual({
      kind: 'retryable',
      code: 'PROVIDER_ERROR',
    });
    expect(classifyFcmError(null)).toEqual({ kind: 'retryable', code: 'PROVIDER_ERROR' });
  });
});

describe('devices', () => {
  it('labels a browser from its User-Agent, never storing the header', () => {
    const chromeWindows =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
    expect(deviceLabel(chromeWindows)).toBe('Chrome en Windows');
    expect(deviceLabel(`${chromeWindows} Edg/131.0`)).toBe('Edge en Windows');
    expect(
      deviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Gecko/20100101 Firefox/133.0'),
    ).toBe('Firefox en macOS');
    expect(deviceLabel('curl/8.0')).toBe('Navegador');
    expect(deviceLabel(undefined)).toBeNull();
    expect(deviceLabel('  ')).toBeNull();
  });

  it('registers and unregisters for the session owner only', async () => {
    const devices = {
      register: vi.fn(() => Promise.resolve()),
      unregister: vi.fn(() => Promise.resolve()),
    } satisfies DeviceRepository;
    const owner = { userId: 7, sessionId: 9 };
    await createRegisterDevice({ devices })(owner, {
      token: 'tok',
      platform: 'WEB',
      userAgent: 'curl/8.0',
    });
    expect(devices.register).toHaveBeenCalledWith({
      userId: 7,
      sessionId: 9,
      token: 'tok',
      platform: 'WEB',
      label: 'Navegador',
    });
    await createUnregisterDevice({ devices })(owner, 'tok');
    expect(devices.unregister).toHaveBeenCalledWith(7, 'tok');
  });
});

describe('push configuration', () => {
  const parse = (env: Record<string, string>) => toPushConfig(pushEnvSchema.parse(env));

  it('is off by default and needs nothing then', () => {
    const config = parse({});
    expect(config).toMatchObject({
      enabled: false,
      firebaseProjectId: null,
      credentialsPath: null,
    });
    expect(pushConfigIssues(config)).toEqual([]);
  });

  it('requires the project and the credential path when enabled, naming variables only', () => {
    expect(pushConfigIssues(parse({ PUSH_ENABLED: 'true', FIREBASE_PROJECT_ID: ' ' }))).toEqual([
      'FIREBASE_PROJECT_ID: required when PUSH_ENABLED=true',
      'GOOGLE_APPLICATION_CREDENTIALS: required when PUSH_ENABLED=true (path to the service account file)',
    ]);
    expect(
      pushConfigIssues(
        parse({
          PUSH_ENABLED: 'true',
          FIREBASE_PROJECT_ID: 'p',
          GOOGLE_APPLICATION_CREDENTIALS: 'C:/keys/sa.json',
        }),
      ),
    ).toEqual([]);
  });
});

describe('consumer push stage', () => {
  it('queues deliveries for the stored notification in the same transaction', async () => {
    const scope = {} as TransactionScope;
    const push = { enqueue: vi.fn(() => Promise.resolve(2)) } satisfies PushOutbox;
    const consumer = createNotificationEventConsumer({
      notifications: {
        typesForEvent: () =>
          Promise.resolve([
            {
              id: 2,
              code: 'ROLES_CHANGED',
              eventType: 'iam.user_roles.changed',
              severity: 'INFO' as const,
              titleTemplate: 'Tus roles cambiaron',
              bodyTemplate: 'Roles: {{roleNames}}.',
              actionKey: null,
              targets: [{ kind: 'EVENT_SUBJECT' as const, targetId: null }],
            },
          ]),
        store: () => Promise.resolve({ notificationId: 77, recipientsAdded: 1 }),
      },
      directory: {
        filterActiveUsers: (ids) => Promise.resolve([...ids]),
        activeUsersWithRole: () => Promise.resolve([]),
        activeUsersWithPermission: () => Promise.resolve([]),
        activeMembersOfGroup: () => Promise.resolve([]),
      },
      push,
    });
    const event: StoredEvent = {
      id: 40,
      type: 'iam.user_roles.changed',
      version: 1,
      aggregateType: 'auth.user',
      aggregateId: 7,
      payload: { subjectUserId: 7, roleNames: ['Lector'] },
      actorUserId: 1,
      requestId: null,
      occurredAt: NOW,
    };
    await consumer.handle(event, scope);
    expect(push.enqueue).toHaveBeenCalledWith(77, [7], scope);
  });
});
