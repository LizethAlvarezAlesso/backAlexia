# ADR-011: Backend-driven UI catalog

- Status: Proposed (design for Phase 4)
- Date: 2026-12-14

## Context

Several applications share the same frontend shell. Adding a report or chart should not require
a frontend release, and users should only see what they are authorised to use.

## Decision

- PostgreSQL holds a catalog of applications, modules, resources, dashboards and widgets.
  Each resource declares `code`, `title`, `resource_type`, `render_type` (`embedded`,
  `bar_chart`, `line_chart`, `pie_chart`, `area_chart`, `table`, `kpi`, `form`), an optional
  dataset, a versioned visual configuration and the permission it requires.
- `GET /api/v1/applications/:id/resources` returns only authorised resources with the endpoint
  to call; the frontend maps `render_type` to components through a component registry.
- Every data/embed endpoint re-checks authorization independently of the catalog.
- Visual configuration is validated against typed, versioned schemas; it can never contain
  executable code, and it is separate from provider configuration (which never leaves the API).

## Alternatives

Hard-coded screens per application (simple, but every change needs a frontend release).

## Consequences

The frontend needs a component registry and must ignore unknown `render_type` values safely.
