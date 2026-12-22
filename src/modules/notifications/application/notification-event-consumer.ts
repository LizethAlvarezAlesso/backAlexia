import {
  EventHandlingError,
  type EventConsumer,
  type EventSubscription,
} from '../../platform-events/index.ts';
import {
  SECURITY_GROUP_ADMIN_APPOINTED,
  SECURITY_GROUP_MEMBER_ADDED,
} from '../../security-groups/index.ts';
import { USER_ROLES_CHANGED } from '../../permissions/index.ts';
import {
  deduplicationKey,
  NOTIFICATION_BODY_MAX_LENGTH,
  NOTIFICATION_TITLE_MAX_LENGTH,
  renderTemplate,
  TemplateValueMissingError,
} from '../domain/notification.ts';
import type { NotificationRepository, RecipientDirectory } from './ports/notification-ports.ts';
import type { PushOutbox } from './ports/push-ports.ts';
import { resolveRecipients } from './recipient-strategies.ts';

/**
 * The notifications Observer of platform events (ADR-016). Declared once here and used by the
 * composition root for both the API (fan-out) and the worker (processing).
 */
export const IN_APP_NOTIFICATIONS_SUBSCRIPTION: EventSubscription = {
  code: 'notifications.in_app',
  subscribesTo: [USER_ROLES_CHANGED, SECURITY_GROUP_MEMBER_ADDED, SECURITY_GROUP_ADMIN_APPOINTED],
};

/**
 * Turns an event into in-app notifications: for every active type of the event, resolve the
 * recipients of its active rules (Strategy per recipient kind), render the templates and store
 * the notification with its inbox entries. Everything runs in the consumption's transaction and
 * is idempotent (deduplication key per event and type). With `push`, the same transaction also
 * queues one push delivery per active device of each recipient (ADR-020); sending happens later.
 */
export function createNotificationEventConsumer(deps: {
  readonly notifications: NotificationRepository;
  readonly directory: RecipientDirectory;
  /** Absent while push is disabled: nothing is queued. */
  readonly push?: PushOutbox;
}): EventConsumer {
  const { notifications, directory, push } = deps;
  return {
    ...IN_APP_NOTIFICATIONS_SUBSCRIPTION,
    async handle(event, scope) {
      const types = await notifications.typesForEvent(event.type, scope);
      for (const type of types) {
        const recipients = await resolveRecipients(type.targets, event, directory, scope);
        if (recipients.length === 0) continue;
        let title: string;
        let body: string;
        try {
          title = renderTemplate(type.titleTemplate, event.payload, NOTIFICATION_TITLE_MAX_LENGTH);
          body = renderTemplate(type.bodyTemplate, event.payload, NOTIFICATION_BODY_MAX_LENGTH);
        } catch (error) {
          if (error instanceof TemplateValueMissingError) {
            throw new EventHandlingError('TEMPLATE_VALUE_MISSING', {
              retryable: false,
              cause: error,
            });
          }
          throw error;
        }
        const { notificationId } = await notifications.store(
          {
            typeId: type.id,
            sourceEventId: event.id,
            deduplicationKey: deduplicationKey(event.id, type.code),
            title,
            body,
            severity: type.severity,
            entityType: event.aggregateId === null ? null : event.aggregateType,
            entityId: event.aggregateId,
            actionKey: type.actionKey,
          },
          recipients,
          scope,
        );
        await push?.enqueue(notificationId, recipients, scope);
      }
    },
  };
}
