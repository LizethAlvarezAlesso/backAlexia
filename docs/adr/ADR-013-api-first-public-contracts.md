# ADR-013: API first and public contracts

- Status: Accepted
- Date: 2026-12-14

## Context

The React frontend (separate repository) and future consumers need a stable, typed contract
without duplicating types by hand or leaking internal models.

## Decision

- Every route declares TypeBox schemas for params, query, headers when relevant, body and
  **responses**; response schemas strip anything not declared, so internal fields cannot leak.
- The OpenAPI 3.1 document is generated from those schemas (`/docs/json`, enabled per
  environment) and is the public contract. The frontend generates its client/types from it
  (openapi-typescript or Orval).
- Versioned base path `/api/v1`. Errors use RFC 9457 Problem Details
  (`application/problem+json`) with a stable `code` and the `requestId`.
- No generic envelope around every response; correct HTTP status codes (never 200 for failures).
- User-supplied schemas are never compiled.
- Only public contracts are shared with the frontend: never domain entities, ORM models,
  configuration or authorization internals.

## Alternatives

Hand-written shared TypeScript types (drift); tRPC (couples the frontend to the server code and
does not serve non-TypeScript consumers).

## Consequences

The frontend's current error reader expects `{ code, message }`; see roadmap D2.
