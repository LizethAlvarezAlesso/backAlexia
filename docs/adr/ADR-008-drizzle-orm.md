# ADR-008: Drizzle ORM and versioned migrations

- Status: Accepted
- Date: 2026-12-14

## Context

We need typed SQL access to PostgreSQL, explicit control over queries (no hidden N+1),
parameterised raw SQL for complex cases and reviewable migrations.

## Decision

- **Drizzle ORM 0.45** over **node-postgres 8** (one pool per process) and **Drizzle Kit 0.31**
  for generating SQL migrations from persistence schemas located in
  `src/modules/*/infrastructure/persistence/schemas/`. `casing: 'snake_case'` in both.
- Drizzle models stay in infrastructure; repositories map them to domain entities and
  application DTOs. They are never API contracts.
- Migrations are versioned SQL files in `drizzle/`, reviewed in pull requests, and applied by a
  dedicated process (`node dist/migrate.js`) holding a PostgreSQL advisory lock, as a job in
  CD, never at API startup. `drizzle-kit push` is not used outside throw-away databases.
- Pool and server-side guards: `statement_timeout`, `idle_in_transaction_session_timeout`,
  connection timeout, `application_name`. Transactions never wrap calls to external services.

## Alternatives

- **Prisma**: heavier runtime and engine, less control over SQL. **Kysely**: excellent query
  builder but no schema/migration generation. **TypeORM**: decorator-heavy, weaker typing.

## Consequences

- Pool sizing rule: replicas × processes × `DATABASE_POOL_MAX` below the server's
  `max_connections` minus a reserve for admin and migrations.
- Drizzle is pre-1.0: upgrades must be read carefully (Dependabot groups them).
- Drizzle Kit needs at least one schema file before it can generate; Phase 1 ships an empty
  migration journal and the first migration arrives with Phase 2.
