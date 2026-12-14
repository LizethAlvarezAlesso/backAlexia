# ADR-005: Hybrid data visualisation

- Status: Proposed (embedding model pending, roadmap D6)
- Date: 2026-12-14

## Context

Some content already exists as Power BI reports; other views are custom React charts, tables
and KPIs. Proxying every report's data through the API would duplicate Power BI's rendering and
security model, and add latency and cost.

## Decision

Two mechanisms, both authorised by the API:

1. **Embedded**: the API authorises the user for the resource, resolves the report, obtains a
   short-lived embed token (with effective identity when row-level security applies) and
   returns the embed configuration. The browser renders with the official Power BI SDK; report
   data does not pass through the API.
2. **Custom**: the API authorises, resolves the registered dataset and provider, runs a
   server-defined query with allowed filters, normalises the result to a versioned contract and
   returns JSON.

Never: _Publish to web_ for private data; client secrets, service principal credentials or
administrative tokens in the browser; direct browser connections to databases or SQL endpoints.

## Alternatives

- **Everything embedded**: limits custom UX and cross-source views.
- **Everything through the API**: rebuilds Power BI features, heavier traffic.

## Consequences

- The licensing/capacity model (_embed for your customers_ vs _embed for your organisation_)
  determines the token type, the identity used and the cost; it must be confirmed (D6).
- PostgreSQL permissions do not replace Power BI RLS: when a shared service principal is used,
  the API must pass the user's effective identity/roles to keep data-level isolation.
