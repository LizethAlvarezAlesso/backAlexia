# ADR-010: Data security and cache isolation

- Status: Proposed (applies from Phase 3)
- Date: 2026-12-14

## Context

The API will cache catalogs, metadata, permissions and analytical results. A cache key that
ignores who is asking can serve one user's data to another; stale permission caches can keep
access alive after a revocation.

## Decision

- `CacheProvider` port with Redis, in-memory and no-op implementations; Redis stays optional.
- Keys of data results include: dataset id, normalised filters, contract version and the
  **effective data scope** of the user (or the user id when scopes cannot be compared).
- Permission caches are short-lived and invalidated on role, grant or user changes; if
  authorization cannot be verified, access is denied, never served from cache.
- Stale results may be served only within a maximum age and are flagged `is_stale: true`.
- Stampede protection (single-flight) for expensive queries.
- In-process memory is never used for sessions or state that must be shared across replicas.

## Alternatives

Per-user caching only (safe but low hit rate); no caching (simplest, possibly too slow:
measured in Phase 5).

## Consequences

Correctness of isolation is covered by dedicated tests (two users, different scopes, same
dataset and filters).
