# ADR-017: Background worker process

- Status: Proposed (implementation approved 2026-12-22; no Azure resource provisioned)
- Date: 2026-12-22

## Context

Platform events ([ADR-016](ADR-016-platform-domain-events-outbox.md)) need a process that
consumes them, retries failures and purges old rows. Doing it inside the API would tie background
work to HTTP replicas, their scaling and their shutdown, and would let a slow consumer degrade
requests. The platform owner approved a separate worker built from the same code base and image,
and deferred any infrastructure provisioning until resources and cost are measured.

## Decision

- **Same repository, same image, three entry points:**

  | Process    | Entry point      | Local             | Image command                  |
  | ---------- | ---------------- | ----------------- | ------------------------------ |
  | API        | `src/main.ts`    | `pnpm dev`        | default `CMD` (`dist/main.js`) |
  | Worker     | `src/worker.ts`  | `pnpm dev:worker` | `node dist/worker.js`          |
  | Migrations | `src/migrate.ts` | `pnpm db:migrate` | `node dist/migrate.js`         |

  Docker Compose runs `postgres`, `migrate`, `api` and `worker` as separate services.

- **The worker is transversal.** It knows only `EventConsumer`s registered in the composition
  root (`src/bootstrap/worker-container.ts`); no feature code lives in it.
- **No HTTP listener.** The worker exposes no endpoint (public or internal). Health is the
  process itself: a fatal error exits with code 1 and the platform restarts it; a database outage
  is logged and retried with backoff without exiting (no crash loops).
- **Processing (per tick):**
  1. Recover expired leases: `PROCESSING` rows whose `locked_until` passed go back to `PENDING`
     (or `FAILED` when attempts are exhausted) with error code `LEASE_EXPIRED`.
  2. For each consumer, claim up to `WORKER_BATCH_SIZE` due rows with
     `FOR UPDATE SKIP LOCKED`, incrementing `attempt_count` and setting `locked_until` and a random
     `lock_token` in the same statement.
  3. Handle claims with at most `WORKER_CONCURRENCY` in parallel, each in its own transaction:
     the consumer's effects, then `PROCESSED` only `WHERE id = … AND lock_token = … AND status =
'PROCESSING' AND locked_until > now()`. Zero rows means the lease was lost: the transaction
     is rolled back and nothing the consumer wrote survives.
  4. On error: back to `PENDING` with exponential backoff and jitter, or `FAILED` when attempts are
     exhausted or the consumer marks the error as not retryable. Only the error code is stored.
  5. Sleep `WORKER_POLL_INTERVAL_MS` unless a batch came back full (then continue at once).
  6. Every `WORKER_PURGE_INTERVAL_MS`, purge events per the retention settings.
- **Graceful shutdown** (SIGTERM/SIGINT, `close-with-grace`): stop claiming, wait for in-flight
  claims, close the pool, within `SHUTDOWN_TIMEOUT_MS`. Claims interrupted by a hard kill are
  recovered by the lease.
- **Structured logs** (pino, JSON, `component: "worker"`): event id, type, consumer code, attempt,
  outcome and error code; never payloads, tokens or personal data.
- **Configuration** (validated in `src/config/worker.ts`): `WORKER_POLL_INTERVAL_MS`,
  `WORKER_BATCH_SIZE`, `WORKER_CONCURRENCY` (must be lower than `DATABASE_POOL_MAX`),
  `WORKER_LEASE_MS` (must exceed `DATABASE_STATEMENT_TIMEOUT_MS`), `WORKER_RETRY_BASE_MS`,
  `WORKER_RETRY_MAX_MS`, `WORKER_PURGE_INTERVAL_MS`, `WORKER_PURGE_BATCH_SIZE`,
  `EVENTS_RETENTION_PROCESSED_DAYS`, `EVENTS_RETENTION_FAILED_DAYS`.

## Deployment and scaling (proposal, not provisioned)

- **Azure Container Apps** (ADR-009), a second Container App in the same environment, same image
  and revision tag as the API, command `node --enable-source-maps dist/worker.js`, **no ingress**,
  no HTTP probes.
- Replicas: start with 1 (min = max = 1). Several replicas are safe (`SKIP LOCKED` + leases), so
  scaling is a configuration change: a KEDA PostgreSQL scaler on the count of due
  `PENDING` rows, or a fixed count, once load is measured.
- Database connections: `replicas × DATABASE_POOL_MAX` must fit in the server budget together with
  the API (see `src/shared/database/postgres.ts`).
- Rollout order: migrations job → worker and API revisions (both tolerate the previous schema for
  one release).
- **Cost**: no resource is created by this ADR. After implementation and tests, measure CPU,
  memory, connections and event volume, then size and price the Container App (expected: the
  smallest consumption profile, 0.25–0.5 vCPU, 0.5–1 GiB) for approval.

## Alternatives

- Run consumers inside the API: couples scaling and shutdown, risks request latency.
- Container Apps **jobs** on a schedule: cheaper when idle but adds minutes of latency and does
  not fit continuous consumption; may be reconsidered for the purge alone.
- Azure Functions: another runtime and deployment model for the same code.

## Consequences

- One more process to deploy, monitor and size; same build and the same configuration schema.
- A consumer must finish within `WORKER_LEASE_MS` (there is no lease heartbeat yet).
- Local development runs the worker with `pnpm dev:worker` or Docker Compose.
