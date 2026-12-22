// Public interface of the notifications module (phase 1: IN_APP inbox, fed by platform events).
// See docs/architecture/notifications-proposal.md. Other code imports from here only.
export type { InboxItem, NotificationSeverity, RecipientKind } from './domain/notification.ts';
export { NOTIFICATION_SEVERITIES, RECIPIENT_KINDS } from './domain/notification.ts';
export type {
  InboxRepository,
  NotificationRepository,
  RecipientDirectory,
} from './application/ports/notification-ports.ts';

// Use cases and the platform-events Observer (wired in src/bootstrap).
export {
  createNotificationEventConsumer,
  IN_APP_NOTIFICATIONS_SUBSCRIPTION,
} from './application/notification-event-consumer.ts';
export {
  createCountUnread,
  createListInbox,
  createMarkAllRead,
  createSetReadStatus,
  type CountUnread,
  type ListInbox,
  type MarkAllRead,
  type SetReadStatus,
} from './application/inbox.use-cases.ts';

export {
  createRegisterDevice,
  createUnregisterDevice,
  type DeviceOwner,
  type RegisterDevice,
  type UnregisterDevice,
} from './application/device.use-cases.ts';
export {
  createPushDelivery,
  type PushDelivery,
  type PushDeliverySettings,
} from './application/push-delivery.ts';
export type {
  PushDeliverySummary,
  PushProvider,
  PushResult,
  SessionActivity,
} from './application/ports/push-ports.ts';

// Adapters.
export {
  createPostgresInboxRepository,
  createPostgresNotificationRepository,
} from './infrastructure/persistence/notification.repository.ts';
export {
  createPostgresDeviceRepository,
  createPostgresPushDeliveryRepository,
  createPostgresPushOutbox,
} from './infrastructure/persistence/push.repository.ts';
export { createFcmPushProvider, type FcmPushProvider } from './infrastructure/fcm-push-provider.ts';
export { createPinoPushDeliveryLog } from './infrastructure/pino-push-delivery-log.ts';

// HTTP.
export {
  INBOX_STATUSES,
  NOTIFICATIONS_ACCESS_PERMISSION,
  notificationRoutes,
  type NotificationRoutesOptions,
} from './presentation/notification.routes.ts';
