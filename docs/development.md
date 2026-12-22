# Development guide

## Prerequisites

| Tool    | Version                | Notes                                                                             |
| ------- | ---------------------- | --------------------------------------------------------------------------------- |
| Node.js | 26.15.0 (LTS)          | `.node-version`; use fnm, nvm or Volta                                            |
| pnpm    | 12.29.0                | `npm install -g pnpm@12.29.0` (Node 25+ no longer ships Corepack)                 |
| Docker  | Engine with Compose v2 | Needed for PostgreSQL, integration tests and the image. Allocate ≥ 4 GB RAM to it |

## Local setup

```bash
pnpm install
cp .env.example .env           # local values; never commit .env
docker compose up -d postgres  # PostgreSQL 18 on 127.0.0.1:5432
pnpm db:migrate                # applies drizzle/ migrations
pnpm dev                       # node --watch src/main.ts → http://localhost:3000
pnpm dev:worker                # node --watch src/worker.ts (background worker, ADR-017)
```

Without Docker, using a PostgreSQL server installed on the machine, replace the
`docker compose` step with the script below. It creates the `platform` role, creates or reuses the database named in `db`, and
prompts for the passwords; the one chosen for `platform` must match `DATABASE_URL` in `.env`.

```bash
psql -h localhost -U postgres -d postgres -v db=platform -f scripts/create-local-database.sql
```

- API docs: <http://localhost:3000/docs> (OpenAPI JSON at `/docs/json`).
- Running the frontend against this API: [frontend-integration.md](frontend-integration.md).
- Probes: `/health/live`, `/health/ready`.
- Everything in containers instead: `docker compose up --build` (postgres → migrate → api +
  worker); `docker compose up --build api` or `… worker` starts only one of them.
- The API and the worker are independent processes: run either alone, or both. The worker has
  no HTTP listener; follow it through its logs (`component: "worker"`).

## Configuration

All variables are documented in [`.env.example`](../.env.example) and validated by
[`src/config/env.ts`](../src/config/env.ts). The process refuses to start on an invalid value and
prints the variable names (never the values). Notable rules:

- `APP_ENV` (`local|development|testing|staging|production`) drives behaviour; `NODE_ENV` only
  tells libraries whether this is a production build.
- In `staging`/`production`: `LOG_FORMAT=json`, `DATABASE_SSL_MODE=verify-full`, CORS origins
  must be `https`, and API docs are off unless `API_DOCS_ENABLED=true`.
- `DATABASE_URL` must not contain `sslmode`; use `DATABASE_SSL_MODE`.
- Behind Container Apps / Front Door set `TRUST_PROXY` to the number of proxy hops, otherwise
  rate limiting sees the proxy's IP for every client.
- The worker reads the same variables plus `WORKER_*` / `EVENTS_*`; at startup it also checks
  `WORKER_CONCURRENCY < DATABASE_POOL_MAX` and `WORKER_LEASE_MS > DATABASE_STATEMENT_TIMEOUT_MS`.
- Secrets come from the environment (in Azure: Key Vault references / Managed Identity), never
  from files baked into images.

## Commands

| Command                                            | What it does                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| `pnpm dev`                                         | Runs `src/main.ts` directly with Node (type stripping) and restarts on change  |
| `pnpm build` / `pnpm start`                        | Compiles to `dist/` / runs the compiled server                                 |
| `pnpm dev:worker` / `pnpm start:worker`            | Runs the background worker from `src/` (watch) / from `dist/`                  |
| `pnpm lint`, `pnpm format:check`, `pnpm typecheck` | Static checks (architecture rules included)                                    |
| `pnpm test`                                        | Unit tests (no external processes)                                             |
| `pnpm test:coverage`                               | Unit tests with the 80 % coverage gate                                         |
| `pnpm test:integration`                            | PostgreSQL integration tests through Testcontainers (Docker required)          |
| `pnpm verify`                                      | Everything CI's quality job runs                                               |
| `pnpm db:generate`                                 | Generates a migration from the persistence schemas (needs at least one schema) |
| `pnpm db:migrate`                                  | Applies pending migrations using `.env`                                        |

## Testing strategy

| Level       | Location                     | Tools                                          | Scope                                                                                           |
| ----------- | ---------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Unit        | `tests/unit`                 | Vitest, `app.inject()`                         | Use cases with fakes, config, error mapping, HTTP baseline (headers, CORS, rate limit, tracing) |
| Integration | `tests/integration`          | Vitest + Testcontainers (`postgres:18-alpine`) | Pool, timeouts, readiness, migration runner                                                     |
| Contract    | `tests/contract` _(Phase 3)_ | Vitest                                         | Provider adapters vs fake providers, dataset contract                                           |
| Security    | `tests/security` _(Phase 2)_ | Vitest                                         | Authentication, authorization, IDOR/BOLA, revocation                                            |
| Load        | _(Phase 5)_                  | k6                                             | 50/100/200 virtual users; p50/p95/p99, error rate, event loop lag, pool saturation              |

Coverage target is 80 % with priority on security-critical code; tests are not written just to
move the number. Process entry points (`main.ts`, `migrate.ts`) are covered by the container
smoke test in CI.

## Adding a module

1. Create `src/modules/<name>/` with only the layers you need:
   `domain/` (pure rules), `application/` (use cases + `ports/`), `infrastructure/` (adapters,
   `persistence/schemas|repositories|mappers`), `presentation/` (`<name>.schemas.ts`,
   `<name>.routes.ts`/`.handlers.ts` when it grows, `<name>.plugin.ts`).
2. Export the public surface from `src/modules/<name>/index.ts`. Other modules import only that.
3. Wire concrete adapters in `src/bootstrap/container.ts` and expose what the HTTP layer needs
   through `AppDependencies`.
4. Register the plugin in `src/bootstrap/register-modules.ts` under `config.api.v1Prefix`.
5. Persistence: put Drizzle tables in `infrastructure/persistence/schemas/*.ts`, run
   `pnpm db:generate`, review the SQL, commit it with the code.
6. Every route: schemas for params/query/body/responses; authentication in `onRequest`,
   authorization and resource access in `preHandler` (Phase 2), no business logic in handlers.

File names are kebab-case with a role suffix: `get-user.use-case.ts`, `user.repository.ts`,
`postgres-user.repository.ts`, `user.mapper.ts`, `user.schemas.ts`, `user.plugin.ts`.

## Troubleshooting

| Symptom                                                                           | Cause / fix                                                                                                            |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `Invalid configuration: - DATABASE_URL: ...`                                      | Fix the listed variables in `.env` (values are intentionally not printed)                                              |
| `/health/ready` returns 503                                                       | PostgreSQL unreachable: `docker compose ps`, check `DATABASE_URL`; the log line `Readiness check failed` has the cause |
| `ERR_PNPM_IGNORED_BUILDS` after adding a dependency                               | Decide whether it really needs install scripts; allow it in `pnpm-workspace.yaml` → `allowBuilds`                      |
| pnpm refuses a just-published version                                             | `minimumReleaseAge` policy: use the previous release or wait                                                           |
| `No schema files found` from `db:generate`                                        | There are no Drizzle schemas yet (expected until Phase 2)                                                              |
| Integration tests fail with "Could not find a working container runtime strategy" | Docker is not running                                                                                                  |
| ESLint `boundaries/dependencies` error                                            | The import crosses a layer or module boundary; see [architecture overview](architecture/overview.md#dependency-rules)  |
