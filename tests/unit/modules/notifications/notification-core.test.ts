import { describe, expect, it, vi } from 'vitest';
import {
  createCountUnread,
  createListInbox,
  createMarkAllRead,
  createSetReadStatus,
} from '../../../../src/modules/notifications/application/inbox.use-cases.ts';
import {
  createNotificationEventConsumer,
  IN_APP_NOTIFICATIONS_SUBSCRIPTION,
} from '../../../../src/modules/notifications/application/notification-event-consumer.ts';
import type {
  InboxRepository,
  NotificationRepository,
  RecipientDirectory,
} from '../../../../src/modules/notifications/application/ports/notification-ports.ts';
import { resolveRecipients } from '../../../../src/modules/notifications/application/recipient-strategies.ts';
import {
  deduplicationKey,
  renderTemplate,
  TemplateValueMissingError,
  type NewNotification,
  type NotificationTypeWithTargets,
  type RecipientTarget,
} from '../../../../src/modules/notifications/domain/notification.ts';
import {
  EventHandlingError,
  type StoredEvent,
} from '../../../../src/modules/platform-events/index.ts';
import type { TransactionScope } from '../../../../src/shared/domain/domain-event.ts';

const SCOPE = {} as TransactionScope;

const event = (overrides: Partial<StoredEvent> = {}): StoredEvent => ({
  id: 40,
  type: 'iam.user_roles.changed',
  version: 1,
  aggregateType: 'auth.user',
  aggregateId: 7,
  payload: { subjectUserId: 7, roleNames: ['Soporte', 'Auditor'] },
  actorUserId: 1,
  requestId: null,
  occurredAt: new Date(0),
  ...overrides,
});

function directory(overrides: Partial<RecipientDirectory> = {}) {
  return {
    filterActiveUsers: vi.fn((ids: readonly number[]) =>
      Promise.resolve(ids.filter((id) => id !== 99)),
    ),
    activeUsersWithRole: vi.fn(() => Promise.resolve([10, 11])),
    activeUsersWithPermission: vi.fn(() => Promise.resolve([11, 12])),
    activeMembersOfGroup: vi.fn(() => Promise.resolve([13])),
    ...overrides,
  } satisfies RecipientDirectory;
}

describe('renderTemplate', () => {
  it('fills strings, numbers and lists and collapses whitespace', () => {
    expect(
      renderTemplate(
        'Grupo «{{groupName}}» ({{ count }}):\n {{roleNames}}',
        { groupName: 'Ventas', count: 3, roleNames: ['A', 'B'] },
        200,
      ),
    ).toBe('Grupo «Ventas» (3): A, B');
  });

  it('says "ninguno" for an empty list', () => {
    expect(renderTemplate('Roles: {{roleNames}}', { roleNames: [] }, 200)).toBe('Roles: ninguno');
  });

  it('never renders a missing, nested or inherited value', () => {
    for (const values of [{}, { name: { nested: true } }, { name: null }, { name: [1] }]) {
      expect(() => renderTemplate('Hola {{name}}', values, 200)).toThrow(TemplateValueMissingError);
    }
    expect(() => renderTemplate('{{toString}}', {}, 200)).toThrow(TemplateValueMissingError);
  });

  it('keeps HTML as inert text and truncates at a character boundary', () => {
    expect(renderTemplate('{{name}}', { name: '<b>x</b>' }, 200)).toBe('<b>x</b>');
    expect(renderTemplate('{{name}}', { name: 'áéíóú' }, 4)).toBe('áéí…');
    expect(renderTemplate('{{name}}', { name: 'abc' }, 3)).toBe('abc');
  });

  it('builds a stable deduplication key per event and type', () => {
    expect(deduplicationKey(40, 'ROLES_CHANGED')).toBe('40:ROLES_CHANGED');
  });
});

describe('recipient strategies', () => {
  const target = (kind: RecipientTarget['kind'], targetId: number | null = null) => ({
    kind,
    targetId,
  });

  it('unites every kind of target, keeps active users only, sorted and without duplicates', async () => {
    const dir = directory();
    const recipients = await resolveRecipients(
      [
        target('USER', 99),
        target('USER', 5),
        target('ROLE', 3),
        target('PERMISSION', 4),
        target('SECURITY_GROUP', 6),
        target('EVENT_SUBJECT'),
        target('EVENT_ACTOR'),
      ],
      event(),
      dir,
      SCOPE,
    );
    expect(recipients).toEqual([1, 5, 7, 10, 11, 12, 13]);
    expect(dir.activeUsersWithRole).toHaveBeenCalledWith(3, SCOPE);
    expect(dir.activeUsersWithPermission).toHaveBeenCalledWith(4, SCOPE);
    expect(dir.activeMembersOfGroup).toHaveBeenCalledWith(6, SCOPE);
  });

  it('skips the activity filter when nobody is targeted', async () => {
    const dir = directory();
    expect(
      await resolveRecipients([target('EVENT_ACTOR')], event({ actorUserId: null }), dir, SCOPE),
    ).toEqual([]);
    expect(dir.filterActiveUsers).not.toHaveBeenCalled();
  });

  it('fails without retry when the subject is missing or a target row is broken', async () => {
    await expect(
      resolveRecipients([target('EVENT_SUBJECT')], event({ payload: {} }), directory(), SCOPE),
    ).rejects.toMatchObject({ code: 'EVENT_SUBJECT_MISSING', retryable: false });
    await expect(
      resolveRecipients([target('ROLE')], event(), directory(), SCOPE),
    ).rejects.toMatchObject({ code: 'RULE_TARGET_MISSING', retryable: false });
  });
});

describe('notification event consumer', () => {
  const TYPE: NotificationTypeWithTargets = {
    id: 2,
    code: 'ROLES_CHANGED',
    eventType: 'iam.user_roles.changed',
    severity: 'INFO',
    titleTemplate: 'Tus roles cambiaron',
    bodyTemplate: 'Roles vigentes: {{roleNames}}.',
    actionKey: null,
    targets: [{ kind: 'EVENT_SUBJECT', targetId: null }],
  };

  function repository(types: NotificationTypeWithTargets[]) {
    const stored: { notification: NewNotification; recipients: readonly number[] }[] = [];
    const repo = {
      typesForEvent: vi.fn(() => Promise.resolve(types)),
      store: vi.fn((notification: NewNotification, recipients: readonly number[]) => {
        stored.push({ notification, recipients });
        return Promise.resolve({ notificationId: 90, recipientsAdded: recipients.length });
      }),
    } satisfies NotificationRepository;
    return { repo, stored };
  }

  it('observes the phase 1 events under a stable code', () => {
    expect(IN_APP_NOTIFICATIONS_SUBSCRIPTION).toEqual({
      code: 'notifications.in_app',
      subscribesTo: [
        'iam.user_roles.changed',
        'iam.security_group_member.added',
        'iam.security_group_admin.appointed',
      ],
    });
  });

  it('renders and stores one notification per type with its recipients', async () => {
    const { repo, stored } = repository([TYPE]);
    const consumer = createNotificationEventConsumer({
      notifications: repo,
      directory: directory(),
    });
    await consumer.handle(event(), SCOPE);
    expect(repo.typesForEvent).toHaveBeenCalledWith('iam.user_roles.changed', SCOPE);
    expect(stored).toEqual([
      {
        notification: {
          typeId: 2,
          sourceEventId: 40,
          deduplicationKey: '40:ROLES_CHANGED',
          title: 'Tus roles cambiaron',
          body: 'Roles vigentes: Soporte, Auditor.',
          severity: 'INFO',
          entityType: 'auth.user',
          entityId: 7,
          actionKey: null,
        },
        recipients: [7],
      },
    ]);
  });

  it('stores nothing when no active person is targeted, and no entity without aggregate id', async () => {
    const { repo, stored } = repository([
      TYPE,
      { ...TYPE, id: 3, code: 'OTHER', targets: [{ kind: 'USER', targetId: 99 }] },
    ]);
    await createNotificationEventConsumer({ notifications: repo, directory: directory() }).handle(
      event({ aggregateId: null }),
      SCOPE,
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.notification).toMatchObject({ entityType: null, entityId: null });
  });

  it('reports a template without its value as a non-retryable failure', async () => {
    const { repo } = repository([{ ...TYPE, bodyTemplate: 'Grupo {{groupName}}' }]);
    const handling = createNotificationEventConsumer({
      notifications: repo,
      directory: directory(),
    }).handle(event(), SCOPE);
    await expect(handling).rejects.toBeInstanceOf(EventHandlingError);
    await expect(handling).rejects.toMatchObject({
      code: 'TEMPLATE_VALUE_MISSING',
      retryable: false,
    });
  });

  it('lets other errors through for the dispatcher to retry', async () => {
    const { repo } = repository([TYPE]);
    repo.store.mockImplementationOnce(() => Promise.reject(new Error('deadlock')));
    await expect(
      createNotificationEventConsumer({ notifications: repo, directory: directory() }).handle(
        event(),
        SCOPE,
      ),
    ).rejects.toThrow('deadlock');
  });
});

describe('inbox use cases', () => {
  function inbox() {
    return {
      list: vi.fn(() => Promise.resolve({ items: [], total: 0 })),
      unreadCount: vi.fn(() => Promise.resolve(2)),
      setRead: vi.fn(() => Promise.resolve(true)),
      markAllRead: vi.fn(() => Promise.resolve(5)),
    } satisfies InboxRepository;
  }

  it('clamps paging to safe bounds', async () => {
    const repo = inbox();
    await createListInbox({ inbox: repo })({
      userId: 7,
      page: -1,
      pageSize: 500,
      unreadOnly: true,
    });
    expect(repo.list).toHaveBeenCalledWith({ userId: 7, page: 0, pageSize: 50, unreadOnly: true });
  });

  it('counts, marks and marks all for the given person', async () => {
    const repo = inbox();
    expect(await createCountUnread({ inbox: repo })(7)).toBe(2);
    await createSetReadStatus({ inbox: repo })(7, 11, true);
    expect(repo.setRead).toHaveBeenCalledWith(7, 11, true);
    expect(await createMarkAllRead({ inbox: repo })(7)).toBe(5);
  });

  it('answers not found for a notification outside the inbox', async () => {
    const repo = inbox();
    repo.setRead.mockResolvedValueOnce(false);
    await expect(createSetReadStatus({ inbox: repo })(7, 11, true)).rejects.toMatchObject({
      code: 'NOTIFICATION_NOT_FOUND',
    });
  });
});
