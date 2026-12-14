# ADR-006: Data provider abstraction

- Status: Proposed (design for Phase 3)
- Date: 2026-12-14

## Context

Datasets live in PostgreSQL, Power BI semantic models, Fabric warehouses and external REST
APIs. The frontend must not depend on where data comes from, and must never be able to choose
connections, credentials, URLs, SQL or DAX.

## Decision

- Capability-based ports in the analytics application layer: `QueryableDataProvider`,
  `EmbeddableResourceProvider`, `ExportableDataProvider` (a provider implements only what it
  supports; capabilities `QUERY`, `EMBED`, `FILTER`, `PAGINATE`, `AGGREGATE`, `EXPORT`).
- A `DataProviderRegistry` maps provider types (registered **in code**) to factories; the
  dataset catalog in PostgreSQL selects which registered provider and configuration to use.
- Queries are defined server-side (`datasets.query_definition`); clients send only a dataset or
  resource id and filters validated against `allowed_filters`.
- The `AuthorizationContext` is built by the API from PostgreSQL, never from client input.
- Results are normalised to a versioned contract; decimals are serialised as strings; no
  automatic fallback between sources that are not semantically equivalent.
- Fake providers back contract tests when real services are unavailable.

## Alternatives

- **One generic interface with every operation**: forces providers to implement unsupported
  operations.
- **Client-supplied queries**: injection, SSRF and data exfiltration risk. Rejected.

## Consequences

- Adding a source means writing an adapter and registering it; no frontend change.
- SSRF is mitigated by allow-listed destinations per registered provider.
