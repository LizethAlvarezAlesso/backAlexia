# CLAUDE.md

Enterprise backend platform: Node.js 26 + TypeScript 6 (strict, ESM) + Fastify 5, modular
monolith with hexagonal layers. Read before changing architecture:
[overview](docs/architecture/overview.md), [roadmap + pending decisions](docs/architecture/roadmap.md),
[ADRs](docs/adr/README.md), [development guide](docs/development.md).

## Verify before finishing any change

```bash
pnpm lint && pnpm format:check && pnpm typecheck && pnpm test:coverage && pnpm build
pnpm test:integration   # when persistence/wiring changed; needs Docker
```

Never report a check as passing without running it. If a tool is unavailable, say so.

## Architecture rules (ESLint enforces most of them)

- Module = `src/modules/<name>/{domain,application,infrastructure,presentation}` + `index.ts`.
  Create only the layers that have code. Other modules import **only** from `index.ts`.
- Dependencies point inwards: presentation/infrastructure → application → domain.
- `domain/` and `application/` are pure TypeScript: no Fastify, TypeBox, Drizzle, pg, ioredis,
  undici, jose, pino or Azure SDK imports. Define a port in `application/ports`, implement it in
  `infrastructure/`.
- Wiring happens only in `src/bootstrap/container.ts` (factories / constructor injection).
  No IoC container, no service locator, no business services decorated onto Fastify.
- No business logic in routes, handlers, hooks or plugins. No SQL in presentation.
- `shared/<area>` must have a single responsibility; it never imports modules or plugins.
- Only `src/config` reads `process.env`. Add new variables to the Zod schema and `.env.example`.
- No import cycles. Relative imports with explicit `.ts` extensions; no path aliases.
- `erasableSyntaxOnly`: no `enum`, namespaces or constructor parameter properties.

## HTTP conventions

- Every route has TypeBox schemas for params, query, body and **responses**; objects use
  `additionalProperties: false`.
- Errors: throw classes from `src/shared/errors` (no HTTP codes in them); the error-handler
  plugin renders RFC 9457 `application/problem+json`. Never expose stack traces, SQL or provider
  messages.
- Paths: `/api/v1/<kebab-case>`; never return 200 for a failure; no generic response envelope.

## Security (non-negotiable)

- Deny by default. Protected endpoints: authenticate in `onRequest`, authorize permission **and**
  the specific resource in `preHandler` (IDOR/BOLA). Fail closed if PostgreSQL is unavailable.
- Identity = `(issuer, subject[, tenant])`, never email. Permissions come from PostgreSQL, not
  from token claims.
- Never accept from clients: SQL, DAX, URLs, connection ids, roles, tenant or data scopes.
- No secrets in code, fixtures, logs or images; credentials live in Key Vault (store references).
- Do not log tokens, cookies, Authorization headers, passwords or full financial results.
- Do not build custom authentication, provision paid Azure resources, or present fake
  integrations as real without explicit approval.

## Persistence

- Drizzle schemas in `infrastructure/persistence/schemas/`; repositories map to domain objects;
  ORM types never cross the module boundary or reach API contracts.
- Migrations: `pnpm db:generate`, review the SQL, commit. Applied by `src/migrate.ts` (separate
  process with advisory lock), never at startup, never `drizzle-kit push`.
- Never keep a transaction open while calling Power BI, Fabric, AI or any external service.
- Money/decimal values are strings or decimal types, not JS `number`.

## Workflow

- Work phase by phase (roadmap). Stop at the end of a phase and wait for approval.
- Branches `feature|fix|refactor|chore|docs|test/<ticket>-<description>`; Conventional Commits;
  code, logs and technical docs in English.
- Dependencies: exact versions, respect pnpm `minimumReleaseAge`, allow install scripts only when
  needed (`pnpm-workspace.yaml`), check peer compatibility first.
