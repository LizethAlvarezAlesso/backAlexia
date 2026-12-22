import type { TransactionScope } from '../../../../shared/domain/domain-event.ts';
import type { PushPlatform } from '../../domain/push.ts';

/** Browsers registered for push (ADR-020). Always scoped by the session user. */
export interface DeviceRepository {
  /**
   * Registers or refreshes `token` for the person and session. A token owned by someone else
   * moves to this person and loses its pending deliveries (one device, one owner).
   */
  register(device: {
    readonly userId: number;
    readonly sessionId: number;
    readonly token: string;
    readonly platform: PushPlatform;
    readonly label: string | null;
  }): Promise<void>;
  /** Revokes the token if it is this person's; discards its pending deliveries. */
  unregister(userId: number, token: string): Promise<void>;
}

/** Push stage of a notification, written in the consumer's transaction. */
export interface PushOutbox {
  /** One PENDING delivery per active device of each recipient; idempotent. Returns rows added. */
  enqueue(
    notificationId: number,
    recipientIds: readonly number[],
    scope: TransactionScope,
  ): Promise<number>;
}

export interface ClaimedDelivery {
  readonly id: number;
  readonly notificationId: number;
  readonly sessionId: number | null;
  readonly token: string;
  readonly title: string;
  readonly body: string;
  /** Including the attempt being made now. */
  readonly attempts: number;
}

export type DeliveryOutcome =
  | { readonly kind: 'sent' }
  | { readonly kind: 'retry'; readonly code: string; readonly availableAt: Date }
  | { readonly kind: 'failed'; readonly code: string }
  /** Will never be sent; `revokeDevice` also revokes the device (invalid token). */
  | { readonly kind: 'discarded'; readonly code: string; readonly revokeDevice: boolean };

export interface PushDeliveryRepository {
  /** Expired leases go back to PENDING, or FAILED when no attempt is left. Returns rows touched. */
  recoverExpiredLeases(maxAttempts: number): Promise<number>;
  /** Claims due deliveries of active devices with SKIP LOCKED and a lease; commits before returning. */
  claim(options: {
    readonly limit: number;
    readonly leaseMs: number;
    readonly lockToken: string;
  }): Promise<ClaimedDelivery[]>;
  /** Records the outcome if the lease is still ours; false when it was lost. */
  complete(id: number, lockToken: string, outcome: DeliveryOutcome): Promise<boolean>;
}

/** Message as the provider sends it: data only, the service worker displays it. */
export interface PushMessage {
  readonly token: string;
  readonly notificationId: number;
  readonly title: string;
  readonly body: string;
}

export type PushResult =
  | { readonly kind: 'sent' }
  /** The token is dead: revoke the device. */
  | { readonly kind: 'invalid-token'; readonly code: string }
  /** Temporary: try again later. */
  | { readonly kind: 'retryable'; readonly code: string }
  /** Permanent for this message. */
  | { readonly kind: 'rejected'; readonly code: string };

/** Push provider (Adapter over FCM). Never called inside a database transaction. */
export interface PushProvider {
  send(message: PushMessage): Promise<PushResult>;
}

/** Of the given session ids, those still open (not revoked, not expired). From the auth module. */
export interface SessionActivity {
  activeSessionIds(sessionIds: readonly number[]): Promise<number[]>;
}

export interface PushDeliveryLog {
  delivered(summary: PushDeliverySummary): void;
  deliveryFailed(details: {
    readonly deliveryId: number;
    readonly code: string;
    readonly attempt: number;
  }): void;
}

export interface PushDeliverySummary {
  readonly recovered: number;
  readonly claimed: number;
  readonly sent: number;
  readonly retried: number;
  readonly failed: number;
  readonly discarded: number;
  readonly leaseLost: number;
  /** True when the batch was full: there is probably more work right away. */
  readonly saturated: boolean;
}
