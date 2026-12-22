import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import {
  createAuthDependencies,
  createContainer,
  type Container,
} from '../../src/bootstrap/container.ts';
import {
  createDomainEventPublisher,
  createEventConsumers,
  createPlatformSubscriptionRegistry,
} from '../../src/bootstrap/event-subscriptions.ts';
import { createWorkerContainer } from '../../src/bootstrap/worker-container.ts';
import type { AppConfig } from '../../src/config/env.ts';
import { createPostgresSessionActivity } from '../../src/modules/auth/index.ts';
import {
  createPostgresPushDeliveryRepository,
  createPushDelivery,
  type PushProvider,
  type PushResult,
} from '../../src/modules/notifications/index.ts';
import { USER_ROLES_CHANGED } from '../../src/modules/permissions/index.ts';
import {
  createEventDispatcher,
  createPostgresEventConsumptionRepository,
  type EventProcessingLog,
} from '../../src/modules/platform-events/index.ts';
import { runMigrations } from '../../src/shared/database/migrator.ts';
import {
  createPostgresConnection,
  type PostgresConnection,
} from '../../src/shared/database/postgres.ts';
import { withTransactionScope } from '../../src/shared/database/transaction-scope.ts';
import { buildTestConfig } from '../helpers/test-config.ts';
import { startTestDatabase, type TestDatabase } from '../helpers/test-database.ts';

/**
 * Push notifications against a real PostgreSQL (ADR-020), with a fake provider in place of FCM:
 * device registration through the API, deliveries queued with the notification, the delivery job
 * and its rules (open session only, dead tokens revoked, one owner per token).
 */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
const silentLogger = pino({ level: 'silent' });
const PASSWORD = 'integration test password';
const silentLog: EventProcessingLog = {
  leasesRecovered: () => undefined,
  processed: () => undefined,
  retryScheduled: () => undefined,
  failed: () => undefined,
  leaseLost: () => undefined,
  purged: () => undefined,
  tickFailed: () => undefined,
};

let database: TestDatabase;
let config: AppConfig;
let connection: PostgresConnection;
let container: Container;
let app: App;
let sqlClient: pg.Pool;
let readerId: number;
let outsiderId: number;
let adminId: number;

/** What the fake FCM received, and what it answers next. */
const sent: { token: string; title: string; body: string; notificationId: number }[] = [];
let nextResults: PushResult[] = [];
const fakeProvider: PushProvider = {
  send(message) {
    sent.push(message);
    return Promise.resolve(nextResults.shift() ?? { kind: 'sent' });
  },
};

const publisher = createDomainEventPublisher(createPlatformSubscriptionRegistry());

async function rolesChanged(subjectUserId: number) {
  await connection.db.transaction((tx) =>
    withTransactionScope(tx, (scope) =>
      publisher.publish(scope, [
        {
          type: USER_ROLES_CHANGED,
          version: 1,
          aggregateType: 'auth.user',
          aggregateId: subjectUserId,
          idempotencyKey: randomUUID(),
          payload: { subjectUserId, roleNames: ['Lector'] },
          actorUserId: adminId,
          requestId: null,
        },
      ]),
    ),
  );
}

const processEvents = (pushEnabled = true) =>
  createEventDispatcher({
    repository: createPostgresEventConsumptionRepository(connection.db),
    consumers: createEventConsumers(connection.db, { pushEnabled }),
    settings: { batchSize: 50, concurrency: 2, leaseMs: 60_000, retryBaseMs: 10, retryMaxMs: 100 },
    clock: { now: () => new Date() },
    random: () => 0,
    newLockToken: randomUUID,
    log: silentLog,
  }).runOnce();

const sendPush = () =>
  createPushDelivery({
    deliveries: createPostgresPushDeliveryRepository(connection.db),
    sessions: createPostgresSessionActivity(connection.db),
    provider: fakeProvider,
    settings: {
      batchSize: 50,
      concurrency: 4,
      leaseMs: 60_000,
      maxAttempts: 3,
      retryBaseMs: 10,
      retryMaxMs: 100,
    },
    clock: { now: () => new Date() },
    random: () => 0,
    newLockToken: randomUUID,
    log: { delivered: () => undefined, deliveryFailed: () => undefined },
  }).runOnce();

async function signIn(username: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email: username, password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  const cookies = Object.fromEntries(response.cookies.map((cookie) => [cookie.name, cookie.value]));
  return {
    cookie: `__Host-session=${cookies['__Host-session'] ?? ''}`,
    'x-xsrf-token': cookies['XSRF-TOKEN'] ?? '',
  };
}
type Session = Awaited<ReturnType<typeof signIn>>;

const register = (session: Session, token: string) =>
  app.inject({
    method: 'PUT',
    url: '/api/v1/notifications/devices',
    headers: {
      ...session,
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36',
    },
    payload: { token, platform: 'WEB' },
  });
const unregister = (session: Session, token: string) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/notifications/devices/unregister',
    headers: session,
    payload: { token },
  });

async function deliveries() {
  const result = await sqlClient.query<{
    token: string;
    status: string;
    last_error_code: string | null;
  }>(`
    SELECT dev.token, d.status, d.last_error_code FROM notifications.notification_deliveries d
    JOIN notifications.notification_devices dev ON dev.id = d.device_id ORDER BY d.id
  `);
  return result.rows;
}

async function devices() {
  const result = await sqlClient.query<{
    token: string;
    user_id: number;
    label: string;
    revoked: boolean;
  }>(`
    SELECT token, user_id, label, revoked_at IS NOT NULL AS revoked
    FROM notifications.notification_devices ORDER BY id
  `);
  return result.rows;
}

beforeAll(async () => {
  database = await startTestDatabase();
  config = buildTestConfig({ DATABASE_URL: database.url, PUSH_ENABLED: 'true' });
  await runMigrations({
    config: config.database,
    migrationsFolder: MIGRATIONS_FOLDER,
    logger: silentLogger,
  });
  sqlClient = new pg.Pool({ connectionString: database.url, max: 2 });
  connection = createPostgresConnection({
    config: config.database,
    applicationName: 'push-notifications-test',
    logger: silentLogger,
  });
  const { createUser, administratorRole } = createAuthDependencies(connection.db, config);
  const person = async (name: string) =>
    (
      await createUser({
        status: 'ACTIVE',
        password: PASSWORD,
        mustChangePassword: false,
        email: `${name}@example.com`,
        username: name,
        firstName: name,
        lastName: 'Test',
      })
    ).id;
  adminId = await person('admin');
  await administratorRole.grantAdministrator(adminId);
  readerId = await person('reader');
  outsiderId = await person('outsider');
  await sqlClient.query(`
    INSERT INTO iam.roles (code, name) VALUES ('lector', 'Lector');
    INSERT INTO iam.role_permissions (role_id, permission_id)
      SELECT r.id, p.id FROM iam.roles r, iam.permissions p
      WHERE r.code = 'lector' AND p.code = 'notifications.access';
    INSERT INTO iam.user_roles (user_id, role_id)
      SELECT u, r.id FROM iam.roles r, unnest(ARRAY[${readerId}, ${outsiderId}]) AS u WHERE r.code = 'lector';
  `);
  container = createContainer({ config, logger: silentLogger });
  app = await buildApp({ config, dependencies: container.dependencies });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await container.dispose();
  await connection.close();
  await sqlClient.end();
  await database.stop();
});

beforeEach(async () => {
  sent.length = 0;
  nextResults = [];
  await sqlClient.query(`
    TRUNCATE notifications.notification_devices, notifications.notifications,
             events.outbox_events, events.event_consumptions CASCADE;
  `);
});

describe('migration 0008', () => {
  it('keeps one owner per token and checks delivery invariants', async () => {
    await sqlClient.query(
      `INSERT INTO notifications.notification_devices (user_id, token) VALUES (${readerId}, 'dup')`,
    );
    await expect(
      sqlClient.query(
        `INSERT INTO notifications.notification_devices (user_id, token) VALUES (${outsiderId}, 'dup')`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      sqlClient.query(
        `INSERT INTO notifications.notification_devices (user_id, token, platform) VALUES (${readerId}, 'x', 'IOS')`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('push from event to browser', () => {
  it('queues one delivery per device with the notification and sends it once', async () => {
    const reader = await signIn('reader');
    expect((await register(reader, 'tok-reader')).statusCode).toBe(204);
    expect((await register(reader, 'tok-reader')).statusCode).toBe(204); // refresh, not a second device
    expect(await devices()).toEqual([
      { token: 'tok-reader', user_id: readerId, label: 'Chrome en Windows', revoked: false },
    ]);

    await rolesChanged(readerId);
    await processEvents();
    expect(await deliveries()).toEqual([
      { token: 'tok-reader', status: 'PENDING', last_error_code: null },
    ]);

    expect(await sendPush()).toMatchObject({ claimed: 1, sent: 1 });
    expect(sent).toEqual([
      {
        token: 'tok-reader',
        notificationId: expect.any(Number) as number,
        title: 'Tus roles cambiaron',
        body: 'Se actualizaron los roles de tu cuenta. Roles vigentes: Lector.',
      },
    ]);
    expect(await deliveries()).toMatchObject([{ status: 'SENT' }]);

    // Redelivery of the event and another pass of the job change nothing.
    await sqlClient.query(
      `UPDATE events.event_consumptions SET status = 'PENDING', processed_at = NULL`,
    );
    await processEvents();
    expect(await sendPush()).toMatchObject({ claimed: 0 });
    expect(sent).toHaveLength(1);
  });

  it('queues nothing while push is disabled', async () => {
    await register(await signIn('reader'), 'tok-reader');
    await rolesChanged(readerId);
    await processEvents(false);
    expect(await deliveries()).toEqual([]);
  });

  it('never sends to a browser whose session was closed', async () => {
    const reader = await signIn('reader');
    await register(reader, 'tok-reader');
    const logout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: reader,
    });
    expect(logout.statusCode).toBeLessThan(300);

    await rolesChanged(readerId);
    await processEvents();
    expect(await sendPush()).toMatchObject({ discarded: 1, sent: 0 });
    expect(sent).toEqual([]);
    expect(await deliveries()).toEqual([
      { token: 'tok-reader', status: 'DISCARDED', last_error_code: 'SESSION_ENDED' },
    ]);
  });

  it('revokes a dead token and retries a temporary failure', async () => {
    const reader = await signIn('reader');
    await register(reader, 'tok-dead');
    await register(reader, 'tok-busy');
    await rolesChanged(readerId);
    await processEvents();
    nextResults = [
      { kind: 'invalid-token', code: 'REGISTRATION_TOKEN_NOT_REGISTERED' },
      { kind: 'retryable', code: 'SERVER_UNAVAILABLE' },
    ];
    expect(await sendPush()).toMatchObject({ discarded: 1, retried: 1 });
    expect(await deliveries()).toEqual([
      { token: 'tok-dead', status: 'DISCARDED', last_error_code: 'TOKEN_INVALID' },
      { token: 'tok-busy', status: 'PENDING', last_error_code: 'SERVER_UNAVAILABLE' },
    ]);
    expect((await devices()).map((d) => [d.token, d.revoked])).toEqual([
      ['tok-dead', true],
      ['tok-busy', false],
    ]);
  });

  it('moves a token to its new owner without the previous owner pending notifications', async () => {
    await register(await signIn('reader'), 'tok-shared');
    await rolesChanged(readerId);
    await processEvents();
    expect(await deliveries()).toHaveLength(1);

    expect((await register(await signIn('outsider'), 'tok-shared')).statusCode).toBe(204);
    expect(await devices()).toMatchObject([{ token: 'tok-shared', user_id: outsiderId }]);
    expect(await deliveries()).toEqual([]);
    expect(await sendPush()).toMatchObject({ claimed: 0 });
  });

  it("unregisters only one's own token and discards its pending deliveries (IDOR)", async () => {
    const reader = await signIn('reader');
    await register(reader, 'tok-reader');
    await rolesChanged(readerId);
    await processEvents();

    const outsider = await signIn('outsider');
    expect((await unregister(outsider, 'tok-reader')).statusCode).toBe(204);
    expect(await devices()).toMatchObject([{ token: 'tok-reader', revoked: false }]);

    expect((await unregister(reader, 'tok-reader')).statusCode).toBe(204);
    expect(await devices()).toMatchObject([{ token: 'tok-reader', revoked: true }]);
    expect(await deliveries()).toMatchObject([
      { status: 'DISCARDED', last_error_code: 'DEVICE_REVOKED' },
    ]);

    await rolesChanged(readerId);
    await processEvents();
    expect(await deliveries()).toHaveLength(1); // a revoked device gets nothing new
  });

  it('recovers an expired lease so the delivery is sent later', async () => {
    await register(await signIn('reader'), 'tok-reader');
    await rolesChanged(readerId);
    await processEvents();
    await sqlClient.query(`
      UPDATE notifications.notification_deliveries
      SET status = 'PROCESSING', attempts = 1, lock_token = gen_random_uuid(),
          locked_until = now() - interval '1 second'
    `);
    expect(await sendPush()).toMatchObject({ recovered: 1, sent: 1 });
  });
});

describe('worker composition with push', () => {
  it('runs events and push in one loop and stops gracefully', async () => {
    await register(await signIn('reader'), 'tok-reader');
    await rolesChanged(readerId);
    const worker = createWorkerContainer({
      config,
      logger: silentLogger,
      pushProvider: fakeProvider,
    });
    expect(worker.pushEnabled).toBe(true);
    const running = worker.worker.start();
    for (let i = 0; i < 50 && sent.length === 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 100));
    await worker.worker.stop();
    await running;
    await worker.dispose();
    expect(sent).toHaveLength(1);
  });
});
