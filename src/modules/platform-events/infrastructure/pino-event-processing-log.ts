import type { Logger } from 'pino';
import type { Claim, EventProcessingLog } from '../application/ports/event-ports.ts';

/**
 * Structured worker log (ADR-017). Identifies the work (event id/type, consumer, attempt) and the
 * outcome; never logs payloads, tokens or personal data.
 */
export function createPinoEventProcessingLog(logger: Logger): EventProcessingLog {
  const fields = (claim: Claim) => ({
    event_id: claim.event.id,
    event_type: claim.event.type,
    consumer: claim.consumerCode,
    consumption_id: claim.consumptionId,
    attempt: claim.attempt,
    max_attempts: claim.maxAttempts,
  });
  return {
    leasesRecovered: (count) => {
      logger.warn({ recovered: count }, 'Expired event leases recovered');
    },
    processed: (claim, durationMs) => {
      logger.info({ ...fields(claim), duration_ms: durationMs }, 'Event processed');
    },
    retryScheduled: (claim, errorCode, retryAt) => {
      logger.warn(
        { ...fields(claim), error_code: errorCode, retry_at: retryAt.toISOString() },
        'Event processing failed; retry scheduled',
      );
    },
    failed: (claim, errorCode) => {
      logger.error({ ...fields(claim), error_code: errorCode }, 'Event processing failed for good');
    },
    leaseLost: (claim) => {
      logger.warn(fields(claim), 'Event lease lost; changes rolled back');
    },
    purged: (count) => {
      logger.info({ deleted: count }, 'Expired platform events purged');
    },
    tickFailed: (error) => {
      logger.error({ err: error }, 'Worker tick failed');
    },
  };
}
