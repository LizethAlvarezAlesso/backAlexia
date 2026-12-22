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
import type { AppConfig } from '../../src/config/env.ts';
import { USER_ROLES_CHANGED } from '../../src/modules/permissions/index.ts';
import {
  createEventDispatcher,
  createPostgresEventConsumptionRepository,
  type EventProcessingLog,
} from '../../src/modules/platform-events/index.ts';
import {
  SECURITY_GROUP_MEMBER_ADDED,
  SECURITY_GROUP_ADMIN_APPOINTED,
} from '../../src/modules/security-groups/index.ts';
import { runMigrations } from '../../src/shared/database/migrator.ts';
import {
  createPostgresConnection,
  type PostgresConnection,
} from '../../src/shared/database/postgres.ts';
import {
  NOTIFICATION_TYPE_CODE_IMMUTABLE,
  pgErrorCode,
} from '../../src/shared/database/serializable.ts';
import { withTransactionScope } from '../../src/shared/database/transaction-scope.ts';
import type { DomainEvent } from '../../src/shared/domain/domain-event.ts';
import { buildTestConfig } from '../helpers/test-config.ts';
import { startTestDatabase, type TestDatabase } from '../helpers/test-database.ts';

/**
 * In-app notifications against a real PostgreSQL: the migration's catalog, the path from a
 * platform event to a person's inbox (through the real dispatcher and consumer), idempotency,
 * recipient strategies and the inbox API with its permission and IDOR rules.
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
let adminId: number;
let readerId: number;
let outsiderId: number;
let inactiveId: number;

const publisher = createDomainEventPublisher(createPlatformSubscriptionRegistry());

async function publish(events: readonly DomainEvent[]) {
  await connection.db.transaction((tx) =>
    withTransactionScope(tx, (scope) => publisher.publish(scope, events)),
  );
}

const event = (overrides: Partial<DomainEvent> & { payload: Record<string, unknown> }) =>
  ({
    type: USER_ROLES_CHANGED,
    version: 1,
    aggregateType: 'auth.user',
    aggregateId: readerId,
    idempotencyKey: randomUUID(),
    actorUserId: adminId,
    requestId: null,
    ...overrides,
  }) satisfies DomainEvent;

function runWorkerOnce() {
  return createEventDispatcher({
    repository: createPostgresEventConsumptionRepository(connection.db),
    consumers: createEventConsumers(connection.db),
    settings: { batchSize: 50, concurrency: 2, leaseMs: 60_000, retryBaseMs: 10, retryMaxMs: 100 },
    clock: { now: () => new Date() },
    random: () => 0,
    newLockToken: randomUUID,
    log: silentLog,
  }).runOnce();
}

type Session = Awaited<ReturnType<typeof login>>;
const sessions = new Map<string, Session>();

/** One session per person for the whole file: signing in on every call trips the rate limit. */
async function signIn(username: string): Promise<Session> {
  const cached = sessions.get(username);
  if (cached !== undefined) return cached;
  const session = await login(username);
  sessions.set(username, session);
  return session;
}

async function login(email: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  const cookies = Object.fromEntries(response.cookies.map((cookie) => [cookie.name, cookie.value]));
  return {
    read: { cookie: `__Host-session=${cookies['__Host-session'] ?? ''}` },
    write: {
      cookie: `__Host-session=${cookies['__Host-session'] ?? ''}`,
      'x-xsrf-token': cookies['XSRF-TOKEN'] ?? '',
    },
  };
}

interface InboxView {
  items: { id: number; type: string; title: string; body: string; readAt: string | null }[];
  total: number;
}

async function inboxOf(email: string, query = '') {
  const session = await signIn(email);
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/notifications${query}`,
    headers: session.read,
  });
  return { response, session };
}

async function inboxUserIds(): Promise<number[]> {
  const result = await sqlClient.query<{ user_id: number }>(
    'SELECT user_id FROM notifications.notification_recipients ORDER BY user_id',
  );
  return result.rows.map((row) => row.user_id);
}

beforeAll(async () => {
  database = await startTestDatabase();
  config = buildTestConfig({ DATABASE_URL: database.url });
  await runMigrations({
    config: config.database,
    migrationsFolder: MIGRATIONS_FOLDER,
    logger: silentLogger,
  });
  sqlClient = new pg.Pool({ connectionString: database.url, max: 2 });
  connection = createPostgresConnection({
    config: config.database,
    applicationName: 'notifications-test',
    logger: silentLogger,
  });
  const { createUser, administratorRole } = createAuthDependencies(connection.db, config);
  const base = { status: 'ACTIVE' as const, password: PASSWORD, mustChangePassword: false };
  const person = (name: string, status: 'ACTIVE' | 'INACTIVE' = 'ACTIVE') =>
    createUser({
      ...base,
      status,
      email: `${name}@example.com`,
      username: name,
      firstName: name,
      lastName: 'Test',
    });
  adminId = (await person('admin')).id;
  await administratorRole.grantAdministrator(adminId);
  readerId = (await person('reader')).id;
  outsiderId = (await person('outsider')).id;
  inactiveId = (await person('inactive', 'INACTIVE')).id;

  // A plain global role holding only the inbox permission, given to the reader.
  await sqlClient.query(`
    INSERT INTO iam.roles (code, name) VALUES ('lector', 'Lector');
    INSERT INTO iam.role_permissions (role_id, permission_id)
      SELECT r.id, p.id FROM iam.roles r, iam.permissions p
      WHERE r.code = 'lector' AND p.code = 'notifications.access';
    INSERT INTO iam.user_roles (user_id, role_id)
      SELECT ${readerId}, id FROM iam.roles WHERE code = 'lector';
    INSERT INTO iam.user_roles (user_id, role_id)
      SELECT ${inactiveId}, id FROM iam.roles WHERE code = 'lector';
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
  await sqlClient.query(`
    TRUNCATE notifications.notifications, notifications.notification_recipients,
             events.outbox_events, events.event_consumptions CASCADE;
    DELETE FROM notifications.notification_rule_recipients WHERE recipient_kind <> 'EVENT_SUBJECT';
  `);
});

describe('migration 0007', () => {
  it('seeds one active type per phase 1 event, notifying the event subject', async () => {
    const types = await sqlClient.query<{ code: string; event_type: string; kinds: string[] }>(`
      SELECT t.code, t.event_type, array_agg(rr.recipient_kind) AS kinds
      FROM notifications.notification_types t
      JOIN notifications.notification_rules r ON r.notification_type_id = t.id AND r.is_active
      JOIN notifications.notification_rule_recipients rr ON rr.rule_id = r.id
      WHERE t.is_active GROUP BY t.code, t.event_type ORDER BY t.code
    `);
    expect(types.rows).toEqual([
      { code: 'ROLES_CHANGED', event_type: USER_ROLES_CHANGED, kinds: ['EVENT_SUBJECT'] },
      {
        code: 'SECURITY_GROUP_ADMIN_APPOINTED',
        event_type: SECURITY_GROUP_ADMIN_APPOINTED,
        kinds: ['EVENT_SUBJECT'],
      },
      {
        code: 'SECURITY_GROUP_MEMBER_ADDED',
        event_type: SECURITY_GROUP_MEMBER_ADDED,
        kinds: ['EVENT_SUBJECT'],
      },
    ]);
  });

  it('registers the inbox permission and keeps type codes immutable', async () => {
    const permission = await sqlClient.query<{ module: string; is_visible: boolean }>(`
      SELECT m.code AS module, m.is_visible FROM iam.permissions p
      JOIN config.modules m ON m.id = p.module_id WHERE p.code = 'notifications.access'
    `);
    expect(permission.rows).toEqual([{ module: 'notifications', is_visible: false }]);
    const error = await sqlClient
      .query(
        `UPDATE notifications.notification_types SET code = 'OTHER' WHERE code = 'ROLES_CHANGED'`,
      )
      .catch((caught: unknown) => caught);
    expect(pgErrorCode(error)).toBe(NOTIFICATION_TYPE_CODE_IMMUTABLE);
  });

  it('rejects a rule recipient whose columns do not match its kind', async () => {
    const error = await sqlClient
      .query(
        `INSERT INTO notifications.notification_rule_recipients (rule_id, recipient_kind)
         SELECT id, 'ROLE' FROM notifications.notification_rules LIMIT 1`,
      )
      .catch((caught: unknown) => caught);
    expect(pgErrorCode(error)).toBe('23514');
  });
});

describe('from a platform event to the inbox', () => {
  it('renders the notification for the subject, once, whatever the deliveries', async () => {
    await publish([event({ payload: { subjectUserId: readerId, roleNames: ['Lector'] } })]);
    expect(await runWorkerOnce()).toMatchObject({ processed: 1 });

    const { response } = await inboxOf('reader');
    expect(response.statusCode).toBe(200);
    expect(response.json<InboxView>()).toMatchObject({
      total: 1,
      items: [
        {
          type: 'ROLES_CHANGED',
          title: 'Tus roles cambiaron',
          body: 'Se actualizaron los roles de tu cuenta. Roles vigentes: Lector.',
          readAt: null,
          entityType: 'auth.user',
          entityId: readerId,
        },
      ],
    });

    await sqlClient.query(
      `UPDATE events.event_consumptions SET status = 'PENDING', processed_at = NULL`,
    );
    await runWorkerOnce();
    expect(await inboxUserIds()).toEqual([readerId]);
  });

  it('skips inactive subjects and fails without retry on a broken payload', async () => {
    await publish([
      event({ payload: { subjectUserId: inactiveId, roleNames: [] } }),
      event({ type: SECURITY_GROUP_MEMBER_ADDED, payload: { subjectUserId: readerId } }),
    ]);
    await runWorkerOnce();
    expect(await inboxUserIds()).toEqual([]);
    const failed = await sqlClient.query<{ status: string; last_error_code: string }>(
      `SELECT status, last_error_code FROM events.event_consumptions WHERE status <> 'PROCESSED'`,
    );
    expect(failed.rows).toEqual([{ status: 'FAILED', last_error_code: 'TEMPLATE_VALUE_MISSING' }]);
  });

  it('reaches holders of a role, a permission and a group, active ones only', async () => {
    await sqlClient.query(`
      INSERT INTO iam.security_groups (code, name) VALUES ('ventas', 'Ventas')
        ON CONFLICT (code) DO NOTHING;
      INSERT INTO iam.group_members (group_id, user_id)
        SELECT id, ${outsiderId} FROM iam.security_groups WHERE code = 'ventas'
        ON CONFLICT DO NOTHING;
      INSERT INTO notifications.notification_rule_recipients (rule_id, recipient_kind, role_id)
        SELECT r.id, 'ROLE', (SELECT id FROM iam.roles WHERE code = 'lector')
        FROM notifications.notification_rules r JOIN notifications.notification_types t
          ON t.id = r.notification_type_id WHERE t.code = 'ROLES_CHANGED';
      INSERT INTO notifications.notification_rule_recipients (rule_id, recipient_kind, permission_id)
        SELECT r.id, 'PERMISSION', (SELECT id FROM iam.permissions WHERE code = 'admin.users.read')
        FROM notifications.notification_rules r JOIN notifications.notification_types t
          ON t.id = r.notification_type_id WHERE t.code = 'ROLES_CHANGED';
      INSERT INTO notifications.notification_rule_recipients (rule_id, recipient_kind, security_group_id)
        SELECT r.id, 'SECURITY_GROUP', (SELECT id FROM iam.security_groups WHERE code = 'ventas')
        FROM notifications.notification_rules r JOIN notifications.notification_types t
          ON t.id = r.notification_type_id WHERE t.code = 'ROLES_CHANGED';
    `);
    await publish([event({ payload: { subjectUserId: readerId, roleNames: ['Lector'] } })]);
    await runWorkerOnce();
    // reader: subject and role; admin: permission; outsider: group; inactive: never.
    expect(await inboxUserIds()).toEqual([adminId, readerId, outsiderId].sort((a, b) => a - b));
  });

  it('keeps the inbox when the source event is purged', async () => {
    await publish([event({ payload: { subjectUserId: readerId, roleNames: ['Lector'] } })]);
    await runWorkerOnce();
    await sqlClient.query('DELETE FROM events.outbox_events');
    const rows = await sqlClient.query<{ source_event_id: number | null }>(
      'SELECT source_event_id FROM notifications.notifications',
    );
    expect(rows.rows).toEqual([{ source_event_id: null }]);
  });
});

describe('inbox API', () => {
  async function notifyReader() {
    await publish([event({ payload: { subjectUserId: readerId, roleNames: ['Lector'] } })]);
    await runWorkerOnce();
    const { response, session } = await inboxOf('reader');
    return { id: response.json<InboxView>().items[0]!.id, session };
  }

  it('denies people without the inbox permission', async () => {
    const { response } = await inboxOf('outsider');
    expect(response.statusCode).toBe(403);
  });

  it('marks read and unread, counts, and marks everything read', async () => {
    const { id, session } = await notifyReader();
    const count = async () =>
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/notifications/unread-count',
          headers: session.read,
        })
      ).json<{ unread: number }>().unread;
    expect(await count()).toBe(1);

    const mark = (read: boolean) =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/notifications/${id}/read-status`,
        headers: session.write,
        payload: { read },
      });
    expect((await mark(true)).statusCode).toBe(204);
    expect(await count()).toBe(0);
    expect((await inboxOf('reader', '?status=UNREAD')).response.json<InboxView>().total).toBe(0);
    expect((await mark(false)).statusCode).toBe(204);
    expect(await count()).toBe(1);

    const all = await app.inject({
      method: 'POST',
      url: '/api/v1/notifications/mark-all-read',
      headers: session.write,
    });
    expect(all.statusCode).toBe(204);
    expect(await count()).toBe(0);
  });

  it("answers 404 for someone else's notification and leaves it untouched (IDOR)", async () => {
    const { id } = await notifyReader();
    const admin = await signIn('admin');
    const response = await app.inject({
      method: 'PUT',
      url: `/api/v1/notifications/${id}/read-status`,
      headers: admin.write,
      payload: { read: true },
    });
    expect(response.statusCode).toBe(404);
    expect((await inboxOf('admin')).response.json<InboxView>().total).toBe(0);
    const unread = await sqlClient.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM notifications.notification_recipients WHERE read_at IS NULL',
    );
    expect(unread.rows[0]?.n).toBe(1);
  });

  it('hides expired notifications', async () => {
    await notifyReader();
    await sqlClient.query(
      `UPDATE notifications.notifications
       SET published_at = now() - interval '2 days', expires_at = now() - interval '1 day'`,
    );
    expect((await inboxOf('reader')).response.json<InboxView>().total).toBe(0);
  });
});

describe('producers (phase 1c): the real API publishes, the worker notifies', () => {
  const titlesOf = async (email: string) =>
    (await inboxOf(email)).response.json<InboxView>().items.map((item) => item.title);

  it('notifies the person whose global roles an administrator changed', async () => {
    const admin = await signIn('admin');
    const roles = await sqlClient.query<{ id: number }>(
      `SELECT id FROM iam.roles WHERE code = 'lector'`,
    );
    const lector = roles.rows[0]!.id;
    const assign = (roleIds: number[]) =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/permissions/users/${readerId}/roles`,
        headers: admin.write,
        payload: { roleIds },
      });

    expect((await assign([lector])).statusCode).toBe(200); // unchanged: no event
    expect(await sqlClient.query('SELECT 1 FROM events.outbox_events')).toMatchObject({
      rowCount: 0,
    });

    const support = await sqlClient.query<{ id: number }>(
      `INSERT INTO iam.roles (code, name) VALUES ('soporte_n1', 'Soporte N1')
       ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    );
    expect((await assign([lector, support.rows[0]!.id])).statusCode).toBe(200);
    await runWorkerOnce();

    const { response } = await inboxOf('reader');
    expect(response.json<InboxView>().items).toMatchObject([
      {
        type: 'ROLES_CHANGED',
        body: 'Se actualizaron los roles de tu cuenta. Roles vigentes: Lector, Soporte N1.',
      },
    ]);
    const outbox = await sqlClient.query<{ actor_user_id: number; idempotency_key: string }>(
      'SELECT actor_user_id, idempotency_key FROM events.outbox_events',
    );
    expect(outbox.rows).toHaveLength(1);
    expect(outbox.rows[0]?.actor_user_id).toBe(adminId);
    expect(outbox.rows[0]?.idempotency_key).toMatch(/^iam\.user_roles\.changed:\d+$/);

    // Restore the reader's single role for the other tests (this change notifies too).
    expect((await assign([lector])).statusCode).toBe(200);
  });

  it('notifies a new member and a newly appointed delegated administrator, once each', async () => {
    const admin = await signIn('admin');
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/security-groups',
      headers: admin.write,
      payload: { code: 'mesa_ayuda', name: 'Mesa de ayuda' },
    });
    expect(created.statusCode).toBe(201);
    const groupId = created.json<{ id: number }>().id;
    const member = () =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/security-groups/${groupId}/members/${readerId}`,
        headers: admin.write,
      });
    const appoint = (validUntil: string | null) =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/security-groups/${groupId}/admins/${readerId}`,
        headers: admin.write,
        payload: { validUntil },
      });

    expect((await member()).statusCode).toBe(204);
    expect((await member()).statusCode).toBe(204); // already a member: no second event
    expect((await appoint(null)).statusCode).toBe(204);
    expect((await appoint('2099-01-01T00:00:00.000Z')).statusCode).toBe(204); // renewal: no event
    await runWorkerOnce();

    expect((await titlesOf('reader')).sort()).toEqual([
      'Ahora administras un grupo de seguridad',
      'Te agregaron a un grupo de seguridad',
    ]);
    const bodies = await sqlClient.query<{ body: string; entity_type: string; entity_id: number }>(
      'SELECT body, entity_type, entity_id FROM notifications.notifications ORDER BY id',
    );
    expect(bodies.rows).toEqual([
      {
        body: 'Ahora formas parte del grupo «Mesa de ayuda».',
        entity_type: 'iam.security_group',
        entity_id: groupId,
      },
      {
        body: 'Te nombraron administrador delegado del grupo «Mesa de ayuda».',
        entity_type: 'iam.security_group',
        entity_id: groupId,
      },
    ]);
    expect(await titlesOf('admin')).toEqual([]);
  });
});
