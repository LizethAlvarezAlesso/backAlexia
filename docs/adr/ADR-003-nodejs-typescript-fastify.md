# ADR-003: Node.js, TypeScript and Fastify

- Status: Accepted
- Date: 2026-12-14

## Context

The frontend team works in TypeScript. The backend is I/O bound (PostgreSQL, Power BI, Fabric,
REST APIs) and must offer schema-driven validation, serialisation and OpenAPI generation.

## Decision

- **Node.js 26 LTS** (26.15.0, pinned in `.node-version`, `engines` and the Docker image).
- **TypeScript 6.0** in strict mode (plus `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `erasableSyntaxOnly`). TypeScript 7 is not used yet because
  `typescript-eslint` supports `<6.1`.
- **ESM** with explicit `.ts` import extensions: Node.js runs the sources directly in
  development (native type stripping, no `tsx`), and `tsc` rewrites them to `.js`
  (`rewriteRelativeImportExtensions`). No path aliases, so runtime and compile-time resolution
  are identical.
- **Fastify 5** with `@fastify/type-provider-typebox` 6 and `typebox` 1.x for HTTP contracts.
- **Zod 4** for environment configuration (also usable outside Fastify, e.g. the migration
  process; same library as the frontend).
- **pnpm 12** with a lockfile, `minimumReleaseAge` supply-chain policy and an allow-list of
  packages permitted to run install scripts.

## Alternatives

- **NestJS**: rich but heavy, decorator-based DI, opinionated module system that overlaps with
  ours. **Express**: no schema-first validation/serialisation, slower.
- **Python/FastAPI for the core**: kept for AI services only (ADR-012).

## Consequences

- One language across frontend and backend; contracts shared through OpenAPI.
- CPU-heavy work must be moved off the event loop (worker threads or separate services).
- `erasableSyntaxOnly` forbids `enum`, namespaces and parameter properties: use `as const`
  objects and union types.
