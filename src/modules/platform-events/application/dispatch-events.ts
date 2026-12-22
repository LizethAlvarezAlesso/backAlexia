import { normalizeErrorCode, retryDelayMs, UNHANDLED_ERROR } from '../domain/event-rules.ts';
import {
  EventHandlingError,
  type Claim,
  type Clock,
  type EventConsumer,
  type EventConsumptionRepository,
  type EventProcessingLog,
} from './ports/event-ports.ts';

export interface DispatchSettings {
  readonly batchSize: number;
  /** Claims handled at the same time (each holds one database connection). */
  readonly concurrency: number;
  readonly leaseMs: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
}

export interface DispatchSummary {
  readonly recovered: number;
  readonly claimed: number;
  readonly processed: number;
  readonly retried: number;
  readonly failed: number;
  readonly leaseLost: number;
  /** True when some consumer filled its batch: there is probably more work right away. */
  readonly saturated: boolean;
}

export interface EventDispatcher {
  /** One pass: recover leases, then claim and handle a batch per consumer. */
  runOnce(): Promise<DispatchSummary>;
}

type Outcome = 'processed' | 'retried' | 'failed' | 'leaseLost';

/** Runs `tasks` with at most `limit` in flight. */
async function inPool<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next] as T;
      next += 1;
      await task(item);
    }
  });
  await Promise.all(lanes);
}

/**
 * Observer dispatch over the outbox (ADR-016/017). Each claim is handled in its own transaction;
 * a failing consumer never blocks another one, and the outcome of every claim is logged.
 */
export function createEventDispatcher(deps: {
  readonly repository: EventConsumptionRepository;
  readonly consumers: readonly EventConsumer[];
  readonly settings: DispatchSettings;
  readonly clock: Clock;
  readonly random: () => number;
  readonly newLockToken: () => string;
  readonly log: EventProcessingLog;
}): EventDispatcher {
  const { repository, consumers, settings, clock, random, newLockToken, log } = deps;

  async function handleFailure(claim: Claim, error: unknown): Promise<Outcome> {
    const known = error instanceof EventHandlingError;
    const errorCode = known ? normalizeErrorCode(error.code) : UNHANDLED_ERROR;
    const exhausted = claim.attempt >= claim.maxAttempts;
    const retryAt =
      exhausted || (known && !error.retryable)
        ? null
        : new Date(
            clock.now().getTime() +
              retryDelayMs(
                claim.attempt,
                { baseMs: settings.retryBaseMs, maxMs: settings.retryMaxMs },
                random,
              ),
          );
    const released = await repository.fail(claim, { errorCode, retryAt });
    if (!released) {
      log.leaseLost(claim);
      return 'leaseLost';
    }
    if (retryAt === null) {
      log.failed(claim, errorCode);
      return 'failed';
    }
    log.retryScheduled(claim, errorCode, retryAt);
    return 'retried';
  }

  async function handleClaim(consumer: EventConsumer, claim: Claim): Promise<Outcome> {
    const started = clock.now().getTime();
    try {
      const result = await repository.complete(claim, (scope) =>
        consumer.handle(claim.event, scope),
      );
      if (result === 'LEASE_LOST') {
        log.leaseLost(claim);
        return 'leaseLost';
      }
      log.processed(claim, clock.now().getTime() - started);
      return 'processed';
    } catch (error) {
      return handleFailure(claim, error);
    }
  }

  return {
    async runOnce() {
      const recovered = await repository.recoverExpiredLeases();
      if (recovered > 0) log.leasesRecovered(recovered);

      const counts: Record<Outcome, number> = { processed: 0, retried: 0, failed: 0, leaseLost: 0 };
      let claimed = 0;
      let saturated = false;
      for (const consumer of consumers) {
        const claims = await repository.claim({
          consumerCode: consumer.code,
          limit: settings.batchSize,
          leaseMs: settings.leaseMs,
          lockToken: newLockToken(),
        });
        claimed += claims.length;
        if (claims.length >= settings.batchSize) saturated = true;
        await inPool(claims, settings.concurrency, async (claim) => {
          counts[await handleClaim(consumer, claim)] += 1;
        });
      }
      return { recovered, claimed, ...counts, saturated };
    },
  };
}
