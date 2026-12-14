# ADR-004: PostgreSQL as the authorization source of truth

- Status: Accepted
- Date: 2026-12-14

## Context

Permissions change at runtime (role changes, revocations, new resources) and are specific to
each application, module and resource. Identity provider tokens carry identity and, at best,
coarse groups; they are valid until they expire.

## Decision

- The identity provider answers **who** the user is (issuer + subject, plus tenant when
  relevant). PostgreSQL answers **what** they may do: roles, permissions, application access,
  resource grants and data scopes.
- Authorization is evaluated by the API on every protected request: deny by default, least
  privilege, permission check **and** resource-level check (IDOR/BOLA).
- If PostgreSQL is unavailable, protected operations fail closed. Readiness depends on
  PostgreSQL for this reason.
- Any permission cache (Phase 5) is short-lived, keyed by user and invalidated on changes.

## Alternatives

- **Permissions in token claims / Entra app roles**: stale until token expiry, limited
  granularity, managed outside the platform.
- **External policy engine (OPA, Cedar)**: powerful but unjustified complexity at this stage;
  the policy layer is isolated so it can be introduced later.

## Consequences

- Revocation is effective on the next request.
- PostgreSQL is a critical dependency: it needs HA and backups in production (Phase 6).
- Every request performs (cacheable) permission resolution; queries must be indexed for it.
