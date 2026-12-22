import type { TransactionScope } from '../../../../shared/domain/domain-event.ts';

/** An event as stored in the outbox, handed to consumers. */
export interface StoredEvent {
  readonly id: number;
  readonly type: string;
  readonly version: number;
  readonly aggregateType: string;
  readonly aggregateId: number | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly actorUserId: number | null;
  readonly requestId: string | null;
  readonly occurredAt: Date;
}

/** Which event types a consumer observes. Declared once in the composition root. */
export interface EventSubscription {
  /** Stable code (`<module>.<purpose>`); renaming it orphans its pending consumptions. */
  readonly code: string;
  readonly subscribesTo: readonly string[];
}

/**
 * Observer of platform events. `handle` runs inside the transaction that marks the consumption
 * as processed: write through `scope` and the effects commit or roll back together with it.
 * Must be idempotent (an event can be delivered again after a lost lease) and must not call
 * external services (ADR-016).
 */
export interface EventConsumer extends EventSubscription {
  handle(event: StoredEvent, scope: TransactionScope): Promise<void>;
}

/** Signals a failure with a stable code; `retryable: false` fails the consumption at once. */
export class EventHandlingError extends Error {
  override readonly name = 'EventHandlingError';
  readonly code: string;
  readonly retryable: boolean;

  constructor(
    code: string,
    options: { readonly retryable?: boolean; readonly cause?: unknown } = {},
  ) {
    super(`Event handling failed: ${code}`, { cause: options.cause });
    this.code = code;
    this.retryable = options.retryable ?? true;
  }
}

/** A consumption leased to this worker until `lockedUntil`. */
export interface Claim {
  readonly consumptionId: number;
  readonly consumerCode: string;
  /** Attempt being made now (1 for the first). */
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly lockToken: string;
  readonly event: StoredEvent;
}

export type CompletionResult = 'PROCESSED' | 'LEASE_LOST';

export interface FailureUpdate {
  readonly errorCode: string;
  /** When to try again; null fails the consumption for good. */
  readonly retryAt: Date | null;
}

export interface PurgeCriteria {
  /** Events whose consumptions are all processed and that occurred before this instant. */
  readonly processedBefore: Date;
  /** Events with a failed consumption (none pending) that occurred before this instant. */
  readonly failedBefore: Date;
  readonly batchSize: number;
}

/** Persistence of consumption progress. Every update is conditioned on the lease it holds. */
export interface EventConsumptionRepository {
  /** Returns expired leases to PENDING (or FAILED when attempts are exhausted). */
  recoverExpiredLeases(): Promise<number>;
  /** Atomically leases up to `limit` due consumptions of one consumer (SKIP LOCKED). */
  claim(request: {
    readonly consumerCode: string;
    readonly limit: number;
    readonly leaseMs: number;
    readonly lockToken: string;
  }): Promise<Claim[]>;
  /**
   * Runs `work` and marks the claim processed in one transaction. If the lease was lost
   * meanwhile, everything is rolled back and `LEASE_LOST` is returned.
   */
  complete(
    claim: Claim,
    work: (scope: TransactionScope) => Promise<void>,
  ): Promise<CompletionResult>;
  /** Releases the lease with a retry time or a final failure. False if the lease was lost. */
  fail(claim: Claim, update: FailureUpdate): Promise<boolean>;
  /** Deletes one batch of events past retention (with their consumptions). */
  purge(criteria: PurgeCriteria): Promise<number>;
}

export interface Clock {
  now(): Date;
}

/** Structured processing log, implemented with the platform logger in the composition root. */
export interface EventProcessingLog {
  leasesRecovered(count: number): void;
  processed(claim: Claim, durationMs: number): void;
  retryScheduled(claim: Claim, errorCode: string, retryAt: Date): void;
  failed(claim: Claim, errorCode: string): void;
  leaseLost(claim: Claim): void;
  purged(count: number): void;
  tickFailed(error: unknown): void;
}
