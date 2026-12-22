import type { TransactionScope } from '../../../shared/domain/domain-event.ts';
import { EventHandlingError, type StoredEvent } from '../../platform-events/index.ts';
import type { RecipientKind, RecipientTarget } from '../domain/notification.ts';
import type { RecipientDirectory } from './ports/notification-ports.ts';

/** Strategy: resolves one kind of target to user ids (not yet filtered by activity). */
type RecipientStrategy = (
  target: RecipientTarget,
  event: StoredEvent,
  directory: RecipientDirectory,
  scope: TransactionScope,
) => Promise<number[]>;

const positiveId = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;

function requireTarget(target: RecipientTarget): number {
  if (target.targetId === null) {
    // The database CHECK makes this impossible; a broken row is not worth retrying.
    throw new EventHandlingError('RULE_TARGET_MISSING', { retryable: false });
  }
  return target.targetId;
}

const STRATEGIES: Readonly<Record<RecipientKind, RecipientStrategy>> = {
  USER: (target) => Promise.resolve([requireTarget(target)]),
  ROLE: (target, _event, directory, scope) =>
    directory.activeUsersWithRole(requireTarget(target), scope),
  PERMISSION: (target, _event, directory, scope) =>
    directory.activeUsersWithPermission(requireTarget(target), scope),
  SECURITY_GROUP: (target, _event, directory, scope) =>
    directory.activeMembersOfGroup(requireTarget(target), scope),
  EVENT_SUBJECT: (_target, event) => {
    const subject = positiveId(event.payload['subjectUserId']);
    if (subject === null) {
      // The producer broke its contract: retrying cannot fix the payload.
      throw new EventHandlingError('EVENT_SUBJECT_MISSING', { retryable: false });
    }
    return Promise.resolve([subject]);
  },
  EVENT_ACTOR: (_target, event) =>
    Promise.resolve(event.actorUserId === null ? [] : [event.actorUserId]),
};

/**
 * Union of every target's recipients, restricted to active users, sorted. Resolution happens when
 * the event is processed, inside the consumer's transaction.
 */
export async function resolveRecipients(
  targets: readonly RecipientTarget[],
  event: StoredEvent,
  directory: RecipientDirectory,
  scope: TransactionScope,
): Promise<number[]> {
  const ids = new Set<number>();
  for (const target of targets) {
    for (const id of await STRATEGIES[target.kind](target, event, directory, scope)) ids.add(id);
  }
  if (ids.size === 0) return [];
  const active = await directory.filterActiveUsers([...ids], scope);
  return [...new Set(active)].sort((a, b) => a - b);
}
