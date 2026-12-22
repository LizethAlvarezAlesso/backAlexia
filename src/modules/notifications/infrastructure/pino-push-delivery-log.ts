import type { Logger } from 'pino';
import type { PushDeliveryLog } from '../application/ports/push-ports.ts';

/** Structured push logs: counters, ids and codes only. Never tokens, titles or bodies. */
export function createPinoPushDeliveryLog(logger: Logger): PushDeliveryLog {
  const log = logger.child({ job: 'push-delivery' });
  return {
    delivered: (summary) => {
      log.info(
        {
          claimed: summary.claimed,
          sent: summary.sent,
          retried: summary.retried,
          failed: summary.failed,
          discarded: summary.discarded,
          lease_lost: summary.leaseLost,
          recovered: summary.recovered,
        },
        'Push deliveries processed',
      );
    },
    deliveryFailed: ({ deliveryId, code, attempt }) => {
      log.warn({ delivery_id: deliveryId, error_code: code, attempt }, 'Push delivery failed');
    },
  };
}
