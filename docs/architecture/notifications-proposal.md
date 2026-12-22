# Notifications and platform events — technical proposal

- Status: **Proposal** (2026-12-22). Supersedes the draft script `notifications_v2.sql`.
  Implemented so far: phase 1a (platform events and worker, ADR-016/017), phase 1b
  (notifications core, ADR-018, migration 0007) and phase 1c (producers in permissions and
  security-groups) and phase 1d (frontend bell in frontAlexia: real adapter, polling of
  the unread counter, mark read and mark all), the last one pending approval. Not implemented yet:
  notification retention, administration and push (provider decided: FCM, see ADR-020).
- Scope decisions given by the platform owner: single application, no `application_id`, no
  `tenant_id`/`organization_id` while roadmap **D4** stays open (this is not a decision on
  multi-organisation), `integer GENERATED ALWAYS AS IDENTITY` primary keys.

Contents: [1 Architecture](#1-architecture) · [2 ERD](#2-entity-relationship-diagram) ·
[3 Data dictionary](#3-data-dictionary) · [4 Folders](#4-folder-structure) ·
[5 Contracts](#5-contracts-between-modules) · [6 ADRs](#6-proposed-adrs) ·
[7 Endpoints](#7-endpoints-and-permissions) · [8 Phases](#8-implementation-phases) ·
[9 Tests](#9-test-strategy) · [10 Risks](#10-risks-and-open-decisions)

---

## 1. Architecture

### 1.1 Two pieces, not one

| Piece                                                                   | What it is                                                                                     | Owns                                                                 |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **Platform events** (`src/modules/platform-events`, schema `events`)    | Transversal, notification-agnostic: transactional outbox + per-consumer processing (Observer). | `events.outbox_events`, `events.event_consumptions`, the dispatcher. |
| **Notifications** (`src/modules/notifications`, schema `notifications`) | One _consumer_ of platform events plus the user inbox API.                                     | Types, rules, rule recipients, notifications, recipients.            |

Producers (roles, permissions, security-groups, users…) never import notifications. They publish
domain events; notifications subscribes. Tomorrow audit projections, e-mail or the AI service can
subscribe without touching producers.

### 1.2 Flow

```mermaid
sequenceDiagram
  autonumber
  participant API as API (Fastify)
  participant UC as Use case (application)
  participant Repo as Producer repository (infrastructure)
  participant PG as PostgreSQL
  participant W as Worker process
  participant C as NotificationEventConsumer
  API->>UC: PUT /permissions/users/:id/roles
  UC->>Repo: setUserRoles(input, context, [UserRolesChanged])
  Repo->>PG: BEGIN (serializable)
  Repo->>PG: update iam.user_roles + audit.events
  Repo->>PG: DomainEventPublisher.publish(scope, events)<br/>→ events.outbox_events + 1 event_consumptions row per subscriber
  Repo->>PG: COMMIT (all or nothing)
  W->>PG: claim PENDING consumptions (FOR UPDATE SKIP LOCKED, lease + lock_token)
  W->>C: handle(event)  (Observer)
  C->>PG: BEGIN: resolve recipients (Strategy) → insert notification + recipients<br/>→ mark consumption PROCESSED where lock_token matches → COMMIT
  API->>PG: GET /notifications (always WHERE user_id = session user)
```

### 1.3 Patterns and where they live

| Pattern                  | Use                                                                                                                                                                                                                                                                                                        |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Observer** (main)      | `EventConsumer` interface: `{ code, subscribesTo: readonly EventType[], handle(event, scope) }`. The `EventConsumerRegistry` (built in the container) knows which consumers observe which event type. Each consumer progresses independently (its own `event_consumptions` row, own retries, own failure). |
| **Transactional outbox** | `DomainEventPublisher` writes the event in the producer's transaction. No event is lost on rollback; none is emitted for a rolled-back change.                                                                                                                                                             |
| **Strategy**             | `RecipientStrategy` per recipient kind (`USER`, `ROLE`, `PERMISSION`, `SECURITY_GROUP`, `EVENT_SUBJECT`, `EVENT_ACTOR`). `DeliveryChannel` per channel (`IN_APP` now; `PUSH` later) — adding FCM is a new strategy, not a domain change.                                                                   |
| **Adapter**              | `IamRecipientDirectory` (translates other modules' public APIs into recipient ids), `PostgresOutboxPublisher`, later `FcmPushAdapter`.                                                                                                                                                                     |
| **Repository**           | `NotificationRepository`, `EventConsumptionRepository`; Drizzle rows mapped to domain objects, never leaked.                                                                                                                                                                                               |
| **Dependency injection** | Factories + constructor injection in `src/bootstrap/container.ts` and a new `src/bootstrap/worker-container.ts`. No IoC container.                                                                                                                                                                         |

### 1.4 Same transaction without leaking Drizzle into application code

Business transactions are opened in repositories today (e.g. the security-groups repository writes
`audit.events` in the same transaction). The proposal keeps that:

- `src/shared/domain/domain-event.ts` (pure TS, allowed by the `coreSharedAreas` lint rule):
  `DomainEvent`, `DomainEventPublisher`, and an opaque `TransactionScope` brand.
- Use cases **build** the events (they know the business meaning) and pass them to the repository
  port method together with the existing `ChangeContext`.
- The producer repository receives a `DomainEventPublisher` by constructor injection and calls
  `publisher.publish(scope, events)` inside its own transaction; the Postgres implementation
  unwraps the scope to the Drizzle `Transaction`.
- Calling `publish` outside a transaction is impossible by type (needs a `TransactionScope`).

### 1.5 Worker process (separate from the API)

- New entry point `src/worker.ts` (like `src/migrate.ts`), its own container, same config schema,
  same image, different command. The API never runs consumers.
- Loop per tick: recover expired leases → claim a batch per consumer (`FOR UPDATE SKIP LOCKED`,
  `attempt_count + 1`, `locked_until = now() + lease`, random `lock_token`) → handle each claim in
  its **own** transaction → finish with `UPDATE … WHERE id = $1 AND lock_token = $2 AND status =
'PROCESSING'`; 0 rows ⇒ the lease was lost ⇒ rollback the effects.
- Exponential backoff with jitter; `FAILED` after `max_attempts`; only an error **code** is stored
  (no stack traces, no provider messages, no personal data).
- Horizontally safe (several replicas never process the same claim), graceful shutdown (finish
  in-flight claims, stop claiming), structured logs with event id and consumer code, metrics
  (claimed, processed, retried, failed, lag).
- Wake-up: polling interval (default 2 s). `LISTEN/NOTIFY` is an optional optimisation later.
- Retention jobs run in the same worker (batched deletes, see §3.4).
- Deployment: a Container App with min replicas 1 (ADR-009). This is a **billable Azure resource
  → needs explicit approval** before provisioning; locally it is `pnpm worker`.

### 1.6 Real-time: polling vs SSE

| Criterion | Polling (`GET /notifications/unread-count`)                                                              | SSE (`GET /notifications/stream`)                                                                                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth      | Same `HttpOnly` session cookie + existing hooks, nothing new.                                            | Cookie is sent by `EventSource` (same origin) but the session must be **re-validated periodically** inside the stream (idle expiry, suspension, revocation are checked "at the next request" today). |
| Infra     | None.                                                                                                    | Long-lived connections through Container Apps ingress (heartbeats < idle timeout), one dedicated `LISTEN` connection per replica (pool max 10 today), sticky-free fan-out via `NOTIFY`.              |
| Cost      | Cheap indexed `count(*)` on a partial index; TanStack Query `refetchInterval` (60 s) + refetch on focus. | More moving parts to test (reconnect, back-pressure, CSRF n/a for GET).                                                                                                                              |
| Latency   | ≤ interval.                                                                                              | ~1 s.                                                                                                                                                                                                |

**Recommendation:** Phase 1 = polling (meets the need, zero new security surface). SSE in a later
phase behind the same `NotificationsRepository` on the frontend, only if latency matters; it would
get its own ADR.

### 1.7 Firebase / push later, without touching the domain

- Phase 1 has **no** channels catalog, devices or deliveries tables (no justified need yet).
- The domain already defines `DeliveryChannel` (Strategy) with `IN_APP` whose delivery is the
  recipient row itself. Phase 3 adds `notification_devices`, `notification_deliveries` (its own
  outbox stage: no transaction open while calling FCM), and `FcmPushAdapter` implementing
  `PushProvider`. The provider choice (FCM vs Web Push/VAPID vs Azure Notification Hubs) is an
  open decision (§10).

---

## 2. Entity-relationship diagram

Existing tables in grey boxes are referenced, not changed.

```mermaid
erDiagram
  AUTH_USERS ||--o{ OUTBOX_EVENTS : "actor (optional)"
  OUTBOX_EVENTS ||--|{ EVENT_CONSUMPTIONS : "one per subscribed consumer"

  NOTIFICATION_TYPES ||--o{ NOTIFICATION_RULES : "configured by"
  NOTIFICATION_RULES ||--|{ NOTIFICATION_RULE_RECIPIENTS : "targets"
  AUTH_USERS ||--o{ NOTIFICATION_RULE_RECIPIENTS : "kind USER"
  IAM_ROLES ||--o{ NOTIFICATION_RULE_RECIPIENTS : "kind ROLE"
  IAM_PERMISSIONS ||--o{ NOTIFICATION_RULE_RECIPIENTS : "kind PERMISSION"
  IAM_SECURITY_GROUPS ||--o{ NOTIFICATION_RULE_RECIPIENTS : "kind SECURITY_GROUP"

  NOTIFICATION_TYPES ||--o{ NOTIFICATIONS : "classifies"
  OUTBOX_EVENTS |o--o{ NOTIFICATIONS : "source (SET NULL on purge)"
  NOTIFICATIONS ||--|{ NOTIFICATION_RECIPIENTS : "inbox entries"
  AUTH_USERS ||--o{ NOTIFICATION_RECIPIENTS : "owner"
  AUTH_USERS ||--o{ NOTIFICATION_RULES : "created_by / updated_by"

  OUTBOX_EVENTS {
    int id PK
    text event_type
    int event_version
    text aggregate_type
    int aggregate_id
    text idempotency_key UK
    jsonb payload
    int actor_user_id FK
    uuid request_id
    timestamptz occurred_at
  }
  EVENT_CONSUMPTIONS {
    int id PK
    int event_id FK
    text consumer_code
    text status
    int attempt_count
    int max_attempts
    timestamptz next_attempt_at
    timestamptz locked_until
    uuid lock_token
    text last_error_code
    timestamptz processed_at
  }
  NOTIFICATION_TYPES {
    int id PK
    text code UK
    text name
    text event_type
    text category
    text severity
    text title_template
    text body_template
    text action_key
    bool is_active
    bool is_system
  }
  NOTIFICATION_RULES {
    int id PK
    int notification_type_id FK
    text name
    bool is_active
    int created_by FK
    int updated_by FK
  }
  NOTIFICATION_RULE_RECIPIENTS {
    int id PK
    int rule_id FK
    text recipient_kind
    int user_id FK
    int role_id FK
    int permission_id FK
    int security_group_id FK
  }
  NOTIFICATIONS {
    int id PK
    int notification_type_id FK
    int source_event_id FK
    text deduplication_key UK
    text title
    text body
    text severity
    text entity_type
    int entity_id
    text action_key
    timestamptz published_at
    timestamptz expires_at
  }
  NOTIFICATION_RECIPIENTS {
    int id PK
    int notification_id FK
    int user_id FK
    timestamptz read_at
  }
```

---

## 3. Data dictionary

Conventions followed (from `0000_core_baseline` and the Drizzle schemas): `text` with `CHECK`
instead of `varchar(n)`, upper-case status values, `snake_case`, `created_at`/`updated_at`
`timestamptz NOT NULL DEFAULT now()`, `config.touch_updated_at()` trigger on every table with
`updated_at`, `created_by`/`updated_by → auth.users(id)` on configuration tables, change history
in the existing `audit.events` (no new audit tables).

### 3.1 Schema `events` (module `platform-events`)

**`events.outbox_events`** — immutable fact log; no `updated_at`, no status (progress lives per
consumer).

| Column          | Type             | Null | Rule                                                                                                                                                                          |
| --------------- | ---------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id              | integer identity | no   | PK                                                                                                                                                                            |
| event_type      | text             | no   | `^[a-z_]+(\.[a-z_]+)+$`, e.g. `iam.user_roles.changed`                                                                                                                        |
| event_version   | integer          | no   | `> 0`, default 1; payload shape version                                                                                                                                       |
| aggregate_type  | text             | no   | e.g. `auth.user`, `iam.security_group`                                                                                                                                        |
| aggregate_id    | integer          | yes  | id of the aggregate (all ids are integer)                                                                                                                                     |
| idempotency_key | text             | no   | UNIQUE; producer-stable, e.g. `iam.user_roles.changed:{auditEventId}`; `btrim <> ''`                                                                                          |
| payload         | jsonb            | no   | `jsonb_typeof = 'object'`; immutable **snapshot** of the fact (ids + minimal data), max 16 KB by CHECK on `pg_column_size`. Not used to model relations: nothing joins on it. |
| actor_user_id   | integer          | yes  | FK `auth.users(id)`                                                                                                                                                           |
| request_id      | uuid             | yes  | correlation with logs/audit                                                                                                                                                   |
| occurred_at     | timestamptz      | no   | default `now()`                                                                                                                                                               |

Indexes: `(occurred_at)` for retention; `(event_type, occurred_at DESC)` for diagnostics.

**`events.event_consumptions`** — one row per (event, subscribed consumer): independent progress
and idempotency per consumer.

| Column                  | Type             | Null | Rule                                                                              |
| ----------------------- | ---------------- | ---- | --------------------------------------------------------------------------------- |
| id                      | integer identity | no   | PK                                                                                |
| event_id                | integer          | no   | FK `events.outbox_events(id)` **ON DELETE CASCADE**                               |
| consumer_code           | text             | no   | `^[a-z_]+(\.[a-z_]+)*$`, stable code of the Observer, e.g. `notifications.in_app` |
| status                  | text             | no   | `PENDING`, `PROCESSING`, `PROCESSED`, `FAILED`                                    |
| attempt_count           | integer          | no   | `>= 0`, `<= max_attempts`                                                         |
| max_attempts            | integer          | no   | `> 0`, default 8                                                                  |
| next_attempt_at         | timestamptz      | no   | default `now()`                                                                   |
| locked_until            | timestamptz      | yes  | set only while `PROCESSING`                                                       |
| lock_token              | uuid             | yes  | set only while `PROCESSING`                                                       |
| last_error_code         | text             | yes  | short code, never a message/stack                                                 |
| processed_at            | timestamptz      | yes  | set iff `PROCESSED`                                                               |
| created_at / updated_at | timestamptz      | no   | touch trigger                                                                     |

Constraints: `UNIQUE (event_id, consumer_code)` (idempotency of fan-out); `CHECK ((status =
'PROCESSING') = (locked_until IS NOT NULL AND lock_token IS NOT NULL))`; `CHECK ((status =
'PROCESSED') = (processed_at IS NOT NULL))`.
Indexes: claim `(consumer_code, next_attempt_at, id) WHERE status = 'PENDING'`; lease
`(locked_until) WHERE status = 'PROCESSING'`; `(status, updated_at)` for retention/monitoring.

### 3.2 Schema `notifications` (module `notifications`)

**`notifications.notification_types`** — catalog seeded by migrations; only name/active/templates
editable (phase 2).

| Column                  | Type             | Null | Rule                                                                      |
| ----------------------- | ---------------- | ---- | ------------------------------------------------------------------------- |
| id                      | integer identity | no   | PK                                                                        |
| code                    | text             | no   | UNIQUE, `^[A-Z][A-Z0-9_]*$`, immutable (trigger, like AL003)              |
| name                    | text             | no   | UI text (Spanish)                                                         |
| event_type              | text             | no   | platform event it reacts to                                               |
| category                | text             | no   | `SECURITY`, `ADMINISTRATION`, `SYSTEM`                                    |
| severity                | text             | no   | `INFO`, `SUCCESS`, `WARNING`, `ERROR`                                     |
| title_template          | text             | no   | ≤ 200 chars; plain text with `{{placeholders}}` from a whitelist per type |
| body_template           | text             | no   | ≤ 1000 chars; plain text, never HTML                                      |
| action_key              | text             | yes  | front-end route key (e.g. `security_groups.detail`), never a URL          |
| is_active               | boolean          | no   | default true                                                              |
| is_system               | boolean          | no   | default true; system types cannot be deleted                              |
| created_at / updated_at | timestamptz      | no   | touch trigger                                                             |

Templates live here, not in a `notification_templates` table, because phase 1 has one channel and
one locale (`es-MX`); a templates table arrives with a second channel or locale.

**`notifications.notification_rules`** — who receives a type.

| Column                  | Type             | Null | Rule                                   |
| ----------------------- | ---------------- | ---- | -------------------------------------- |
| id                      | integer identity | no   | PK                                     |
| notification_type_id    | integer          | no   | FK `notification_types(id)`            |
| name                    | text             | no   |                                        |
| is_active               | boolean          | no   | default true                           |
| created_by / updated_by | integer          | yes  | FK `auth.users(id)` (null = migration) |
| created_at / updated_at | timestamptz      | no   | touch trigger                          |

**`notifications.notification_rule_recipients`** — normalised targets (replaces the JSONB
`recipient_config`).

| Column            | Type             | Null | Rule                                                                           |
| ----------------- | ---------------- | ---- | ------------------------------------------------------------------------------ |
| id                | integer identity | no   | PK                                                                             |
| rule_id           | integer          | no   | FK `notification_rules(id)` ON DELETE CASCADE                                  |
| recipient_kind    | text             | no   | `USER`, `ROLE`, `PERMISSION`, `SECURITY_GROUP`, `EVENT_SUBJECT`, `EVENT_ACTOR` |
| user_id           | integer          | yes  | FK `auth.users(id)`                                                            |
| role_id           | integer          | yes  | FK `iam.roles(id)`                                                             |
| permission_id     | integer          | yes  | FK `iam.permissions(id)`                                                       |
| security_group_id | integer          | yes  | FK `iam.security_groups(id)`                                                   |
| created_at        | timestamptz      | no   |                                                                                |

`CHECK`: exactly the column of its kind is set and the others are null (`EVENT_*` kinds have all
four null; they are resolved from the event's aggregate/actor). Partial unique indexes per kind,
e.g. `UNIQUE (rule_id, role_id) WHERE recipient_kind = 'ROLE'`; one-row-only for `EVENT_*`.
Indexes on each FK column (`WHERE … IS NOT NULL`).

**`notifications.notifications`** — the rendered message, immutable (no `updated_at`).

| Column                  | Type             | Null | Rule                                                                                     |
| ----------------------- | ---------------- | ---- | ---------------------------------------------------------------------------------------- |
| id                      | integer identity | no   | PK                                                                                       |
| notification_type_id    | integer          | no   | FK `notification_types(id)`                                                              |
| source_event_id         | integer          | yes  | FK `events.outbox_events(id)` **ON DELETE SET NULL** (event purge must not delete inbox) |
| deduplication_key       | text             | no   | UNIQUE; `{eventId}:{typeCode}` from consumers; `btrim <> ''`                             |
| title                   | text             | no   | ≤ 200, rendered                                                                          |
| body                    | text             | no   | ≤ 1000, rendered                                                                         |
| severity                | text             | no   | copied from the type at publish time (later edits do not rewrite history)                |
| entity_type / entity_id | text / integer   | yes  | what the action opens; both or neither                                                   |
| action_key              | text             | yes  | copied from the type                                                                     |
| published_at            | timestamptz      | no   | default `now()`                                                                          |
| expires_at              | timestamptz      | yes  | `> published_at`                                                                         |
| created_at              | timestamptz      | no   |                                                                                          |

Indexes: `(notification_type_id)`, `(source_event_id) WHERE NOT NULL`, `(published_at)` for
retention.

**`notifications.notification_recipients`** — inbox entry per user; the only row users change.

| Column                  | Type             | Null | Rule                                                                   |
| ----------------------- | ---------------- | ---- | ---------------------------------------------------------------------- |
| id                      | integer identity | no   | PK                                                                     |
| notification_id         | integer          | no   | FK `notifications(id)` ON DELETE CASCADE                               |
| user_id                 | integer          | no   | FK `auth.users(id)` (users are logically deleted, the FK never blocks) |
| read_at                 | timestamptz      | yes  | null = unread                                                          |
| created_at / updated_at | timestamptz      | no   | touch trigger                                                          |

Constraints: `UNIQUE (notification_id, user_id)`.
Indexes: inbox `(user_id, created_at DESC, id DESC)`; unread counter
`(user_id) WHERE read_at IS NULL`.
`seen_at` and `archived_at` from the draft are dropped: phase 1 needs read/unread only; archive
can be added later as a nullable column without breaking anything.

### 3.3 Integrity, idempotency, concurrency

| Concern                                     | Guarantee                                                                                                                                                             |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Event emitted iff business change committed | Same transaction (`TransactionScope`).                                                                                                                                |
| Producer retries                            | `outbox_events.idempotency_key` UNIQUE; `ON CONFLICT DO NOTHING`.                                                                                                     |
| Fan-out once per consumer                   | `UNIQUE (event_id, consumer_code)`.                                                                                                                                   |
| Two workers, one claim                      | `FOR UPDATE SKIP LOCKED` + `lock_token` checked on finish.                                                                                                            |
| Consumer reprocessing after a crash         | Notifications: `deduplication_key` UNIQUE + recipients `UNIQUE (notification_id, user_id)` with `ON CONFLICT DO NOTHING`, in the **same** transaction as `PROCESSED`. |
| Mark as read twice                          | `read_at = COALESCE(read_at, now())`; idempotent 204.                                                                                                                 |
| Code stability                              | Trigger keeps `notification_types.code` immutable; `consumer_code` and `event_type` are code constants.                                                               |

### 3.4 Retention (worker job, batched, configurable through `src/config`)

| Data                                                   | Default                                                      | Rule                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------- |
| `outbox_events` whose consumptions are all `PROCESSED` | 30 days                                                      | delete event (cascade); notifications keep `source_event_id = NULL` |
| `outbox_events` with a `FAILED` consumption            | 90 days                                                      | kept for diagnosis, then deleted                                    |
| `notifications`                                        | 180 days after `published_at`, or 30 days after `expires_at` | delete (cascade recipients)                                         |
| Rule / type changes                                    | kept                                                         | they are audited in `audit.events` (already governed)               |

Deletes run in batches of 1,000 with `LIMIT` via `ctid`/id subquery, outside peak hours, never in
one long transaction.

### 3.5 Grants

Same as the rest of the database: the runtime role of the API/worker gets only DML on these
tables; `REVOKE ALL … FROM PUBLIC` in the custom migration.

---

## 4. Folder structure

```text
src/
  shared/domain/
    domain-event.ts            # DomainEvent, DomainEventPublisher, TransactionScope (pure TS)
  modules/
    platform-events/
      domain/
        event-consumption.ts   # status machine, backoff policy (pure)
      application/
        ports/event-ports.ts   # EventConsumer (Observer), EventConsumptionRepository, Clock
        consumer-registry.ts   # which consumers observe which event types
        dispatch-events.ts     # use case: recover → claim → handle → finish
        purge-events.ts        # retention use case
      infrastructure/persistence/
        schemas/events.schema.ts
        postgres-outbox-publisher.ts   # implements DomainEventPublisher
        event-consumption.repository.ts
      index.ts
    notifications/
      domain/
        notification.ts        # Notification, InboxEntry, severity, template rendering rules
        recipient-rule.ts
      application/
        ports/notification-ports.ts   # NotificationRepository, RecipientDirectory, DeliveryChannel
        recipient-strategies/         # one Strategy per recipient kind
        notification-event-consumer.ts # EventConsumer implementation (Observer)
        inbox.use-cases.ts            # list, unread count, mark read/unread, mark all read
        purge-notifications.ts
      infrastructure/
        persistence/schemas/notifications.schema.ts
        persistence/notification.repository.ts
        iam-recipient-directory.adapter.ts   # uses roles/permissions/security-groups index.ts
        channels/in-app.channel.ts
      presentation/
        notification.routes.ts + notification.schemas.ts (TypeBox)
      index.ts
  bootstrap/
    container.ts               # + publisher injected into producer repositories
    worker-container.ts        # consumers, dispatcher, retention
  worker.ts                    # new entry point (pnpm worker)
drizzle/
  0006_platform_events.sql     # generated + custom (triggers, grants)
  0007_notifications.sql       # generated + custom (triggers, seed types/rules, module + permissions)
docs/adr/ADR-016…ADR-019
```

---

## 5. Contracts between modules

All through `index.ts`; nobody reads another module's tables.

| From → To                                                           | Contract                                                                                                                                                                                                                                 | Notes                                                                             |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Producers → `shared/domain`                                         | `DomainEvent<TType, TPayload>`, `DomainEventPublisher.publish(scope, events)`                                                                                                                                                            | Producers depend on the abstraction only.                                         |
| `bootstrap` → producers                                             | Producer repository factories receive a `DomainEventPublisher`                                                                                                                                                                           | e.g. `createPostgresSecurityGroupRepository({ db, publisher })`.                  |
| Producers → anyone                                                  | Event type constants + payload types exported from the producer's `index.ts` (e.g. `SECURITY_GROUP_MEMBER_ADDED`)                                                                                                                        | Versioned with `event_version`; payload changes are additive or bump the version. |
| `notifications` → `platform-events`                                 | Implements `EventConsumer`; registers with `consumerCode = 'notifications.in_app'`                                                                                                                                                       | Observer registration happens in the container.                                   |
| `notifications` → `roles`, `permissions`, `security-groups`, `auth` | **New read ports** to add to their `index.ts`: `listActiveUserIdsByRole(roleId)`, `listActiveUserIdsWithPermission(permissionId)` (set-based equivalent of `iam.has_permission`), `listActiveMemberIds(groupId)`, `isActiveUser(userId)` | Read-only, return ids; resolution happens when the event is processed.            |
| `notifications` → `auth` (presentation)                             | Existing authentication hook and session context                                                                                                                                                                                         | No new auth mechanism.                                                            |

Phase 1 producers (to prove the pattern with real value):

| Event type                           | Producer                                             | Notification type                | Default recipients           |
| ------------------------------------ | ---------------------------------------------------- | -------------------------------- | ---------------------------- |
| `iam.user_roles.changed`             | permissions (`PUT /permissions/users/:userId/roles`) | `ROLES_CHANGED`                  | `EVENT_SUBJECT` (the person) |
| `iam.security_group_member.added`    | security-groups                                      | `SECURITY_GROUP_MEMBER_ADDED`    | `EVENT_SUBJECT`              |
| `iam.security_group_admin.appointed` | security-groups                                      | `SECURITY_GROUP_ADMIN_APPOINTED` | `EVENT_SUBJECT`              |

Report/maintenance types from the draft are not seeded: there is no producer for them yet.

---

## 6. Proposed ADRs

Each one separate, status **Proposal** until accepted.

| ADR                                                            | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ADR-016 Platform domain events with a transactional outbox** | `events` schema; `DomainEventPublisher` port in `shared/domain`; publish inside the producer's transaction; Observer consumers with per-consumer progress (`event_consumptions`); at-least-once + idempotent consumers; fan-out at publish time from a code registry (trade-off: a consumer added later does not receive old events — acceptable, documented). Alternatives rejected: in-process `EventEmitter` (lost on crash), message broker (Service Bus: billable, more infra; revisit if cross-service). |
| **ADR-017 Background worker process**                          | `src/worker.ts`, same image, separate Container App; leases with `SKIP LOCKED`; no transaction open during external calls; retention jobs; needs cost approval.                                                                                                                                                                                                                                                                                                                                                |
| **ADR-018 Notifications module (in-app first)**                | Data model of §3; no tenant/application columns while D4 is open (explicit non-decision); templates on the type until a second channel/locale; immutable rendered notifications; recipients resolved at processing time; respects ADR-015.                                                                                                                                                                                                                                                                     |
| **ADR-019 Inbox freshness: polling first**                     | Polling of `unread-count`; SSE deferred with the conditions in §1.6.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| _(later)_ ADR-020 Push provider                                | FCM vs Web Push (VAPID) vs Azure Notification Hubs; device registration; credentials in Key Vault. Not written until phase 3 is approved.                                                                                                                                                                                                                                                                                                                                                                      |

---

## 7. Endpoints and permissions

OpenAPI (TypeBox, `additionalProperties: false`, responses declared, RFC 9457 errors) is written
and reviewed **before** handlers. The frontend contract (`AppNotification`) gets regenerated from it.

### 7.1 Permissions (seeded by migration, `<module>.<action>` as today)

| Code                                     | Module                                                    | Meaning                                        | Delegable through security groups (ADR-015) |
| ---------------------------------------- | --------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------- |
| `notifications.access`                   | `notifications` (GROUP, not in menu, like `ai_assistant`) | Own inbox, counter, read state                 | Yes (not `admin.*`)                         |
| `admin.notifications.read` _(phase 2)_   | `admin.notifications`                                     | See types and rules                            | No (`admin.*` never reaches groups)         |
| `admin.notifications.manage` _(phase 2)_ | `admin.notifications`                                     | Edit types (name, active, templates) and rules | No                                          |

`notifications.access` is granted to every system role by the migration so all signed-in people
get an inbox, while staying deny-by-default and revocable with a DENY exception.

### 7.2 Phase 1 — inbox (own data only)

| Method & path                               | Body / query                                                | Response                               | Authorization                                                                  |
| ------------------------------------------- | ----------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------ |
| `GET /api/v1/notifications`                 | `page` (0-based), `pageSize` (≤ 50), `status = ALL\|UNREAD` | `200 { items: Notification[], total }` | session + `notifications.access`; SQL always `WHERE r.user_id = :sessionUser`  |
| `GET /api/v1/notifications/unread-count`    | —                                                           | `200 { unread: integer }`              | same                                                                           |
| `PUT /api/v1/notifications/:id/read-status` | `{ read: boolean }`                                         | `204`                                  | same + the row must belong to the user → otherwise **404** (no existence leak) |
| `POST /api/v1/notifications/mark-all-read`  | —                                                           | `204`                                  | same; only own unread rows                                                     |

`Notification` item: `{ id, type, severity, title, body, actionKey, entityType, entityId,
publishedAt, readAt }`. `id` is the notification id; ownership is checked through the recipient
row, never trusted from the client. CSRF header required on `PUT`/`POST` as today. Expired or
future-dated notifications are excluded.

### 7.3 Phase 2 — administration (global administrators)

`GET/PATCH /api/v1/notification-types[/:id]` and `GET/POST/PATCH/DELETE
/api/v1/notification-rules[/:id]` (recipients nested in the rule body). Rules can target roles,
permissions or groups only with `admin.notifications.manage`; delegated group administrators get
no rule management in this proposal (ADR-015 keeps administration out of groups).

### 7.4 Security rules applied

- Recipients are resolved **when the event is processed**, from active users only; a rule never
  sends someone data they could not see: notification bodies carry names/ids already visible to
  the recipient, never financial data or secrets.
- Templates render plain text with an allow-list of placeholders; the frontend renders text, never
  HTML.
- No client input reaches recipient resolution, event types, SQL or URLs (`action_key` is mapped to
  routes by the frontend).
- Errors from consumers are stored as codes; logs carry event id/consumer code, not payloads.

---

## 8. Implementation phases

Each phase ends with `pnpm lint && pnpm format:check && pnpm typecheck && pnpm test:coverage &&
pnpm build && pnpm test:integration` and stops for approval.

| Phase                      | Content                                                                                                                                                                     | Done when                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| **0. Decisions**           | Accept ADR-016…019; approve worker cost; confirm phase-1 event list.                                                                                                        | ADRs accepted.                                                                  |
| **1a. Platform events**    | `shared/domain` types, `events` schema + migration 0006, outbox publisher, consumptions repository, dispatcher use case, `src/worker.ts` (local only), retention of events. | Integration tests of atomicity, leasing and idempotency green; no producer yet. |
| **1b. Notifications core** | OpenAPI first; migration 0007 (tables, triggers, types, rules, module + `notifications.access`); domain, strategies, consumer, inbox use cases and routes.                  | Inbox API passes contract and IDOR tests.                                       |
| **1c. Producers**          | Emit the three events from permissions and security-groups (new read ports in their `index.ts`).                                                                            | A role change produces an unread notification end-to-end.                       |
| **1d. Frontend**           | Replace `notifications.pending/empty` adapter, polling of unread count, mark read / all read.                                                                               | Bell shows real data; mocks still work with `VITE_USE_MOCKS`.                   |
| **2. Administration**      | Types/rules admin API + UI, audit of changes.                                                                                                                               | Admin screens behind `admin.notifications.*`.                                   |
| **3. Push**                | Provider ADR, devices + deliveries tables, `PUSH` channel strategy, Key Vault credentials.                                                                                  | Only after cost/provider approval.                                              |
| **Later**                  | SSE, archive, preferences per user, e-mail.                                                                                                                                 | On demand.                                                                      |

---

## 9. Test strategy

| Level                                                                | What                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Unit** (Vitest, no I/O)                                            | Consumption state machine and backoff; template rendering (placeholders, escaping, length limits); each recipient strategy with fake directories; consumer builds the right `deduplication_key`; inbox use cases (pagination limits, ownership errors) with in-memory fakes.                           |
| **Integration** (real PostgreSQL in Docker, `pnpm test:integration`) | Migrations apply on an empty DB and on a copy of the current schema; CHECK/FK/unique constraints reject bad rows; producer rollback ⇒ no outbox row; commit ⇒ event + one consumption per subscriber; repository mapping; retention deletes in batches and keeps notifications when events are purged. |
| **HTTP / contract**                                                  | Every route against its TypeBox schema; 401 without session, 403 without `notifications.access` (and with a DENY), **404 for another user's notification**, CSRF required on `PUT`/`POST`, pagination bounds.                                                                                          |
| **Concurrency**                                                      | Two dispatchers in parallel on 1,000 events ⇒ each consumption processed exactly once; lease expiry while a worker is "stuck" ⇒ another worker reclaims and the late finish updates 0 rows and rolls back; `SKIP LOCKED` does not starve; mark-all-read concurrent with new notifications.             |
| **Idempotency**                                                      | Same event processed twice ⇒ one notification, one recipient row per user; producer retry with the same `idempotency_key` ⇒ one event; mark read twice ⇒ same `read_at`.                                                                                                                               |
| **Resilience**                                                       | Worker shutdown mid-batch; database unavailable ⇒ worker backs off, API fails closed; `FAILED` after `max_attempts`.                                                                                                                                                                                   |

Coverage thresholds stay as configured; concurrency tests run in the integration suite.

---

## 10. Risks and open decisions

| #   | Risk / decision                                                                                                        | Mitigation / owner                                                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | **D4 multi-organisation** still open: adding `organization_id` later means migrating every notifications/events table. | Tables are small and owned by one module; repositories already filter by user. Decide D4 before production data grows.                      |
| R2  | `integer` identity on high-volume tables (recipients, consumptions).                                                   | At 1,000 users × 20 notifications/day ≈ 7.3 M rows/year; with retention, far from 2.1 B. Revisit if "all users" broadcasts become frequent. |
| R3  | Worker is a new billable Azure resource.                                                                               | Explicit approval before provisioning; locally `pnpm worker`.                                                                               |
| R4  | Recipient rules could leak information (e.g. notify a group about another group).                                      | Phase 1 only `EVENT_SUBJECT`; phase 2 rules managed by global admins; bodies hold no sensitive data.                                        |
| R5  | Large fan-out ("permission X" with many holders) inside one transaction.                                               | Batch inserts, cap per notification, metric; split into chunks keyed by dedup if needed.                                                    |
| R6  | Event payload evolution.                                                                                               | `event_version`, additive changes, consumers tolerate unknown fields.                                                                       |
| R7  | At-least-once delivery means a consumer _must_ be idempotent.                                                          | Enforced by unique keys + tests in §9.                                                                                                      |
| R8  | Frontend contract changes (`id` becomes integer, new endpoints).                                                       | OpenAPI first; frontend adapter swap in phase 1d.                                                                                           |
| D1  | Push provider (FCM / Web Push / Notification Hubs).                                                                    | ADR-020, phase 3.                                                                                                                           |
| D2  | Retention periods (30/90/180 days) — legal/business confirmation.                                                      | Product owner.                                                                                                                              |
| D3  | Whether delegated administrators should ever configure notifications for their groups.                                 | Not in this proposal; would need an ADR-015 amendment.                                                                                      |
| D4' | SSE timing.                                                                                                            | After phase 1, based on usage.                                                                                                              |
