# ADR-002: Hexagonal architecture (ports and adapters) inside each module

- Status: Accepted
- Date: 2026-12-14

## Context

Business rules (authorization, dataset access, normalisation) must stay testable and stable
while infrastructure changes: Power BI, Fabric, REST APIs and other databases will be added and
swapped; HTTP is only one of the entry points (jobs and messaging will follow).

## Decision

Each module uses up to four layers: `domain` (pure TypeScript), `application` (use cases and
ports), `infrastructure` (adapters implementing ports) and `presentation` (Fastify routes,
schemas, handlers). Dependencies point inwards. Concrete adapters are chosen only in the
composition root (`src/bootstrap/container.ts`) using constructor/factory injection; there is
no IoC container and no service locator. Layers are created only when a module has code for
them (YAGNI): the `health` module, for instance, has no domain layer.

## Alternatives

- **IoC container (tsyringe, awilix, inversify)**: unnecessary at this size; explicit factories
  are typed end to end and easier to follow. Revisit if wiring becomes a burden.
- **Fastify decorators as a dependency container**: rejected; it couples business code to the
  framework and hides dependencies.

## Consequences

- Use cases are unit-tested with fakes, without HTTP or databases.
- More files per feature than a CRUD layout; mitigated by keeping small modules flat.
- ESLint rules forbid framework/infrastructure imports in domain and application code.
