import type { TransactionScope } from '../../../../shared/domain/domain-event.ts';
import type {
  InboxItem,
  NewNotification,
  NotificationTypeWithTargets,
} from '../../domain/notification.ts';

/** Read access to IAM for recipient resolution (implemented over the auth module's directory). */
export interface RecipientDirectory {
  /** Of the given ids, those that belong to active users. */
  filterActiveUsers(userIds: readonly number[], scope: TransactionScope): Promise<number[]>;
  /** Active users holding the role through a current global assignment. */
  activeUsersWithRole(roleId: number, scope: TransactionScope): Promise<number[]>;
  /** Active users for whom `iam.has_permission` is true now. */
  activeUsersWithPermission(permissionId: number, scope: TransactionScope): Promise<number[]>;
  /** Active members of an active security group. */
  activeMembersOfGroup(groupId: number, scope: TransactionScope): Promise<number[]>;
}

/** Writes and reads of the notifications schema. */
export interface NotificationRepository {
  /** Active types reacting to `eventType`, with the targets of their active rules. */
  typesForEvent(eventType: string, scope: TransactionScope): Promise<NotificationTypeWithTargets[]>;
  /**
   * Stores the notification and one inbox entry per recipient, idempotently: an existing
   * deduplication key or recipient is left as it is.
   */
  store(
    notification: NewNotification,
    recipientIds: readonly number[],
    scope: TransactionScope,
  ): Promise<{ readonly notificationId: number; readonly recipientsAdded: number }>;
}

export interface InboxQuery {
  readonly userId: number;
  readonly page: number;
  readonly pageSize: number;
  readonly unreadOnly: boolean;
}

/** The inbox of one person. Every method is scoped by `userId`: no cross-user access exists. */
export interface InboxRepository {
  list(query: InboxQuery): Promise<{ readonly items: InboxItem[]; readonly total: number }>;
  unreadCount(userId: number): Promise<number>;
  /** False when the notification does not exist in this person's visible inbox. */
  setRead(userId: number, notificationId: number, read: boolean): Promise<boolean>;
  markAllRead(userId: number): Promise<number>;
}
