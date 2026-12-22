# ADR-016: Platform domain events with a transactional outbox

- Status: Proposed
- Date: 2026-12-22

## Context

Notifications are the first feature that must react to changes made by other modules (role
changes, security-group memberships). Audit projections, e-mail and the AI service will follow.
Producers must not import their consumers (ADR-001: modules talk only through `index.ts`), and a
reaction must neither be lost when the process crashes after a commit nor happen for a change that
was rolled back. A message broker (Azure Service Bus) is billable infrastructure that has not been
approved, and the platform already relies on PostgreSQL as its source of truth (ADR-004).

## Decision

- **Transversal mechanism, not part of any feature.** Module `platform-events`, schema `events`:
  - `events.outbox_events`: immutable facts (type, version, aggregate, idempotency key, JSON
    snapshot payload, actor, request id, time). An UPDATE trigger rejects changes.
  - `events.event_consumptions`: one row per (event, subscribed consumer) with its own status
    (`PENDING`, `PROCESSING`, `PROCESSED`, `FAILED`), attempts, lease and last error code.
- **Port `DomainEventPublisher`** (`src/shared/domain/domain-event.ts`, pure TypeScript):
  `publish(scope, events)`. The opaque `TransactionScope` can only be obtained from an open
  database transaction (`src/shared/database/transaction-scope.ts`), so an event is always written
  in the producer's own transaction: emitted if and only if the business change commits.
  Use cases build the events; producer repositories receive the publisher by injection.
- **Observer.** A consumer implements `EventConsumer` (`code`, `subscribesTo`, `handle`). The
  composition root declares the subscriptions once (`src/bootstrap/event-subscriptions.ts`); the
  publisher fans an event out to one consumption row per subscribed consumer at publish time.
- **At-least-once, idempotent consumers.** A consumer's database effects and the `PROCESSED` mark
  share one transaction; consumers must still be idempotent (unique keys, `ON CONFLICT DO
NOTHING`) because a lease can expire. Producer retries are absorbed by the unique
  `idempotency_key`.
- **No external calls inside a consumer's transaction.** A consumer that must call an external
  provider records its own pending work (its own outbox stage) and does the call outside.
- **Errors** are stored as short codes (`EventHandlingError.code`), never messages, stack traces
  or payloads. Retries use exponential backoff with jitter up to `max_attempts`, then `FAILED`.
- **Retention**: events whose consumptions are all `PROCESSED` are purged after
  `EVENTS_RETENTION_PROCESSED_DAYS` (30); events with a `FAILED` consumption after
  `EVENTS_RETENTION_FAILED_DAYS` (90); in batches, never while a consumption is pending.
- **Contracts**: event types are `<area>.<entity>.<verb>` constants exported by the producer's
  `index.ts`, with `event_version` for payload evolution (additive changes, or a new version).

## Alternatives

- In-process `EventEmitter`: loses events on crash and couples the reaction to the request.
- Azure Service Bus / Event Grid: more infrastructure and cost; revisit if events must cross
  service boundaries (for example to the polyglot AI services of ADR-012).
- Fan-out by the worker instead of at publish time: lets a new consumer see old events, but adds a
  dispatch stage and a status on the event. Rejected for now; a consumer added later only
  receives events published after its deployment.
- `LISTEN/NOTIFY` only: not durable.

## Consequences

- Producers gain one INSERT per event (plus one per subscriber) inside their transaction.
- The API and the worker must agree on the subscription list; both build it from the same
  composition-root file, so a deployment changes both together.
- Consumers must be written idempotently; tests cover reprocessing.
- Needs the worker process of [ADR-017](ADR-017-background-worker.md).
