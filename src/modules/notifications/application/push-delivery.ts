import { retryDelayMs } from '../../platform-events/index.ts';
import { PUSH_ERROR } from '../domain/push.ts';
import type {
  ClaimedDelivery,
  DeliveryOutcome,
  PushDeliveryLog,
  PushDeliveryRepository,
  PushDeliverySummary,
  PushProvider,
  PushResult,
  SessionActivity,
} from './ports/push-ports.ts';

export interface PushDeliverySettings {
  readonly batchSize: number;
  readonly concurrency: number;
  readonly leaseMs: number;
  readonly maxAttempts: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
}

export interface PushDelivery {
  /** One pass: recover leases, claim a batch, send outside any transaction, record outcomes. */
  runOnce(): Promise<PushDeliverySummary>;
}

/**
 * Push delivery job of the worker (ADR-020). The claim commits before the provider is called and
 * the outcome is recorded in its own short transaction, guarded by the lock token: no transaction
 * is ever open during the network call.
 */
export function createPushDelivery(deps: {
  readonly deliveries: PushDeliveryRepository;
  readonly sessions: SessionActivity;
  readonly provider: PushProvider;
  readonly settings: PushDeliverySettings;
  readonly clock: { now(): Date };
  readonly random: () => number;
  readonly newLockToken: () => string;
  readonly log: PushDeliveryLog;
}): PushDelivery {
  const { deliveries, sessions, provider, settings, clock, random, log } = deps;

  function outcomeOf(result: PushResult, delivery: ClaimedDelivery): DeliveryOutcome {
    switch (result.kind) {
      case 'sent':
        return { kind: 'sent' };
      case 'invalid-token':
        return { kind: 'discarded', code: PUSH_ERROR.TOKEN_INVALID, revokeDevice: true };
      case 'rejected':
        return { kind: 'failed', code: result.code };
      case 'retryable':
        if (delivery.attempts >= settings.maxAttempts) return { kind: 'failed', code: result.code };
        return {
          kind: 'retry',
          code: result.code,
          availableAt: new Date(
            clock.now().getTime() +
              retryDelayMs(
                delivery.attempts,
                { baseMs: settings.retryBaseMs, maxMs: settings.retryMaxMs },
                random,
              ),
          ),
        };
    }
  }

  async function send(delivery: ClaimedDelivery): Promise<DeliveryOutcome> {
    try {
      return outcomeOf(
        await provider.send({
          token: delivery.token,
          notificationId: delivery.notificationId,
          title: delivery.title,
          body: delivery.body,
        }),
        delivery,
      );
    } catch {
      // Unclassified provider failure: never its message, only a code.
      return outcomeOf({ kind: 'retryable', code: PUSH_ERROR.PROVIDER_ERROR }, delivery);
    }
  }

  return {
    async runOnce() {
      const recovered = await deliveries.recoverExpiredLeases(settings.maxAttempts);
      const lockToken = deps.newLockToken();
      const claimed = await deliveries.claim({
        limit: settings.batchSize,
        leaseMs: settings.leaseMs,
        lockToken,
      });
      const summary = {
        recovered,
        claimed: claimed.length,
        sent: 0,
        retried: 0,
        failed: 0,
        discarded: 0,
        leaseLost: 0,
      };
      if (claimed.length === 0) return { ...summary, saturated: false };

      // A signed-out browser must not receive notifications (ADR-020).
      const sessionIds = [
        ...new Set(claimed.flatMap((d) => (d.sessionId === null ? [] : [d.sessionId]))),
      ];
      const open = new Set(
        sessionIds.length === 0 ? [] : await sessions.activeSessionIds(sessionIds),
      );

      const process = async (delivery: ClaimedDelivery) => {
        const outcome: DeliveryOutcome =
          delivery.sessionId === null || !open.has(delivery.sessionId)
            ? { kind: 'discarded', code: PUSH_ERROR.SESSION_ENDED, revokeDevice: false }
            : await send(delivery);
        if (!(await deliveries.complete(delivery.id, lockToken, outcome))) {
          summary.leaseLost += 1;
          return;
        }
        if (outcome.kind === 'sent') summary.sent += 1;
        else if (outcome.kind === 'retry') summary.retried += 1;
        else if (outcome.kind === 'discarded') summary.discarded += 1;
        else {
          summary.failed += 1;
          log.deliveryFailed({
            deliveryId: delivery.id,
            code: outcome.code,
            attempt: delivery.attempts,
          });
        }
      };

      for (let start = 0; start < claimed.length; start += settings.concurrency) {
        await Promise.all(claimed.slice(start, start + settings.concurrency).map(process));
      }
      const result = { ...summary, saturated: claimed.length === settings.batchSize };
      log.delivered(result);
      return result;
    },
  };
}
