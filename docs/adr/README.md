# Architecture Decision Records

Each ADR records one decision: context, decision, alternatives, consequences and status.
Status values: **Proposed** (not yet confirmed by the platform owners), **Accepted**,
**Superseded by ADR-NNN**. To change an accepted decision, write a new ADR that supersedes it.

| ADR                                                        | Title                                                  | Status                |
| ---------------------------------------------------------- | ------------------------------------------------------ | --------------------- |
| [001](ADR-001-modular-monolith.md)                         | Modular monolith                                       | Accepted              |
| [002](ADR-002-hexagonal-architecture.md)                   | Hexagonal architecture                                 | Accepted              |
| [003](ADR-003-nodejs-typescript-fastify.md)                | Node.js, TypeScript and Fastify                        | Accepted              |
| [004](ADR-004-postgresql-authorization-source-of-truth.md) | PostgreSQL as authorization source of truth            | Accepted              |
| [005](ADR-005-hybrid-data-visualization.md)                | Hybrid data visualisation architecture                 | Proposed              |
| [006](ADR-006-data-provider-abstraction.md)                | Data provider abstraction                              | Proposed              |
| [007](ADR-007-identity-provider-strategy.md)               | Identity provider strategy                             | Superseded by ADR-014 |
| [008](ADR-008-drizzle-orm.md)                              | Drizzle ORM                                            | Accepted              |
| [009](ADR-009-azure-container-apps.md)                     | Azure Container Apps                                   | Proposed              |
| [010](ADR-010-data-security-and-cache-isolation.md)        | Data security and cache isolation                      | Proposed              |
| [011](ADR-011-backend-driven-ui.md)                        | Backend-driven UI                                      | Proposed              |
| [012](ADR-012-polyglot-ai-services.md)                     | Polyglot architecture for AI services                  | Accepted              |
| [013](ADR-013-api-first-public-contracts.md)               | API first and public contracts                         | Accepted              |
| [014](ADR-014-hybrid-authentication.md)                    | Hybrid authentication (email + password and Microsoft) | Accepted              |
| [015](ADR-015-delegated-administration-security-groups.md) | Global and delegated administration (security groups)  | Proposed              |
| [016](ADR-016-platform-domain-events-outbox.md)            | Platform domain events with a transactional outbox     | Proposed              |
| [017](ADR-017-background-worker.md)                        | Background worker process                              | Proposed              |
| [018](ADR-018-notifications-in-app.md)                     | Notifications module (in-app first)                    | Proposed              |
| [019](ADR-019-inbox-polling-first.md)                      | Inbox freshness: polling first                         | Proposed              |
| [020](ADR-020-push-notifications-fcm.md)                   | Push notifications with Firebase Cloud Messaging       | Proposed              |
