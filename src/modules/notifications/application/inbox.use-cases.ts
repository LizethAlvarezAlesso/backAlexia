import { ResourceNotFoundError } from '../../../shared/errors/index.ts';
import { INBOX_MAX_PAGE_SIZE, type InboxItem } from '../domain/notification.ts';
import type { InboxRepository } from './ports/notification-ports.ts';

/**
 * The person's own inbox. `userId` always comes from the authenticated session, never from the
 * request, and every repository call is scoped by it (no IDOR is possible by construction).
 */

export interface InboxPage {
  readonly items: readonly InboxItem[];
  readonly total: number;
}

export type ListInbox = (query: {
  readonly userId: number;
  readonly page: number;
  readonly pageSize: number;
  readonly unreadOnly: boolean;
}) => Promise<InboxPage>;
export type CountUnread = (userId: number) => Promise<number>;
export type SetReadStatus = (
  userId: number,
  notificationId: number,
  read: boolean,
) => Promise<void>;
export type MarkAllRead = (userId: number) => Promise<number>;

export function createListInbox(deps: { readonly inbox: InboxRepository }): ListInbox {
  return (query) =>
    deps.inbox.list({
      ...query,
      page: Math.max(0, query.page),
      pageSize: Math.min(Math.max(1, query.pageSize), INBOX_MAX_PAGE_SIZE),
    });
}

export function createCountUnread(deps: { readonly inbox: InboxRepository }): CountUnread {
  return (userId) => deps.inbox.unreadCount(userId);
}

export function createSetReadStatus(deps: { readonly inbox: InboxRepository }): SetReadStatus {
  return async (userId, notificationId, read) => {
    // Another person's notification answers exactly like a missing one: no existence leak.
    if (!(await deps.inbox.setRead(userId, notificationId, read))) {
      throw new ResourceNotFoundError('NOTIFICATION_NOT_FOUND', 'The notification was not found.');
    }
  };
}

export function createMarkAllRead(deps: { readonly inbox: InboxRepository }): MarkAllRead {
  return (userId) => deps.inbox.markAllRead(userId);
}
