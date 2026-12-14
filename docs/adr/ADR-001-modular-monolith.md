# ADR-001: Modular monolith

- Status: Accepted
- Date: 2026-12-14

## Context

The platform serves several enterprise applications with 50–200 concurrent users initially and
one small team. Requirements will change while the first applications are built. Microservices
would add network failure modes, distributed transactions, per-service pipelines and
observability costs before there is evidence that independent scaling or deployment is needed.

## Decision

Build one deployable API organised as feature modules (`src/modules/<module>`), each registered
as an encapsulated Fastify plugin and exposing a single public interface (`index.ts`).
Modules communicate through those interfaces (and, when there is a real need, in-process domain
events), never through each other's tables or ORM models. ESLint enforces the boundaries.

## Alternatives

- **Microservices from day one**: rejected as premature (cost, operational complexity).
- **Layered monolith (controllers/services/models)**: rejected; it couples features through
  shared layers and makes later extraction hard.

## Consequences

- Single build, deploy and database; simple local development and transactions.
- A module can later become a service because its contract is already explicit; its tables
  must stay owned by that module to keep this possible.
- Boundary discipline must be preserved by review and lint rules, or the monolith degrades.
