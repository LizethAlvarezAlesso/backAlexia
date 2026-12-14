# Enterprise Platform API

Backend platform for the organisation's enterprise applications: identity and access
management, application/resource catalogs, analytics (Power BI, Microsoft Fabric, PostgreSQL,
REST) and integration with AI services.

**Stack:** Node.js 26 LTS · TypeScript 6 (strict, ESM) · Fastify 5 · TypeBox · Drizzle ORM +
PostgreSQL 18 · Zod · Pino · Vitest + Testcontainers · pnpm 12 · Docker · GitHub Actions.

**Architecture:** modular monolith, hexagonal layers per module, composition root with explicit
factories, PostgreSQL as the authorization source of truth. See
[docs/architecture/overview.md](docs/architecture/overview.md) and the [ADRs](docs/adr/README.md).

## Status

Phase 1 (foundation) is implemented: configuration, application factory, plugins (security
headers, CORS, rate limiting, RFC 9457 errors, structured logging, OpenAPI), health probes,
PostgreSQL pool, migration runner, Docker, CI. Business modules start in Phase 2; see the
[roadmap and pending decisions](docs/architecture/roadmap.md).

## Quick start

```bash
pnpm install
cp .env.example .env
docker compose up -d postgres
pnpm db:migrate
pnpm dev            # http://localhost:3000/docs
```

Full guide: [docs/development.md](docs/development.md).

## Project layout

```text
src/
  main.ts, migrate.ts   process entry points (server, migrations)
  app.ts                buildApp(): Fastify app without listening (used by tests)
  bootstrap/            composition root, module registration, graceful shutdown
  config/               environment validation → immutable AppConfig
  plugins/              cross-cutting Fastify plugins
  modules/<module>/     domain · application · infrastructure · presentation · index.ts
  shared/               errors, database, observability, resilience, http contracts
tests/                  unit/, integration/, helpers/
drizzle/                versioned SQL migrations
docs/                   architecture, ADRs, development guide
```

## Quality gates

`pnpm verify` runs lint (including architecture boundaries and import cycles), formatting,
type-checking, unit tests with an 80 % coverage gate and the build. CI additionally runs the
PostgreSQL integration tests, dependency audit, secret scanning, image build with a Trivy scan
and a Docker Compose smoke test including graceful shutdown.
