# Architecture overview

Status: Phase 1 (foundation) implemented. Everything marked _target_ is design for later phases.

## 1. Goals and constraints

- One backend platform shared by several enterprise applications (admin systems, dashboards,
  reports, AI agent integrations).
- PostgreSQL is the source of truth for identities, authorization, catalogs and audit.
- Analytical data mostly stays in Power BI / Microsoft Fabric. The backend **centralises
  authorization**, not necessarily the transport of every data point.
- 50–200 concurrent users initially, 24/7 as an operational target, horizontal scaling.
  These are sizing hypotheses; nothing is assumed about performance until load tests run.
- Modular monolith first; module boundaries strong enough to extract services later.

## 2. System context (C4 level 1) — target

```mermaid
flowchart LR
  user([Business user])
  admin([Platform administrator])
  web[React SPA<br/>frontAlexia]
  api[[Enterprise Platform API<br/>Node.js · Fastify]]
  entra[(Microsoft Entra ID)]
  pbi[(Power BI Service)]
  fabric[(Microsoft Fabric)]
  ext[(External REST APIs)]
  ai[[AI services<br/>Python · FastAPI]]

  user --> web
  admin --> web
  web -- "HTTPS / JSON (OpenAPI)" --> api
  web -- "Power BI JS SDK<br/>(embed token issued by the API)" --> pbi
  web -. "sign-in (OIDC)" .-> entra
  api -- "validate tokens (JWKS)" --> entra
  api -- "REST API, embed tokens" --> pbi
  api -- "SQL endpoint / REST" --> fabric
  api --> ext
  api -- "HTTP / Service Bus" --> ai
```

## 3. Containers (C4 level 2) — target on Azure

```mermaid
flowchart TB
  subgraph Azure
    fd[Azure Front Door + WAF<br/><i>when public exposure requires it</i>]
    subgraph aca[Azure Container Apps environment]
      api[API replicas<br/>min 2 · max 10]
      job[Migration job<br/>node dist/migrate.js]
    end
    pg[(Azure Database for PostgreSQL<br/>Flexible Server)]
    kv[(Key Vault)]
    redis[(Azure Managed Redis<br/><i>Phase 5, if needed</i>)]
    mon[(Azure Monitor /<br/>Application Insights)]
    acr[(Container Registry)]
  end
  web[React SPA] --> fd --> api
  api --> pg
  job --> pg
  api -- "Managed Identity" --> kv
  api -.-> redis
  api -- "OpenTelemetry" --> mon
  acr --> aca
```

## 4. Components inside the API (C4 level 3)

```mermaid
flowchart TB
  subgraph entry[Entry points]
    main[main.ts<br/>process lifecycle]
    migrate[migrate.ts<br/>migration process]
  end
  app[app.ts · buildApp]
  subgraph boot[bootstrap/]
    container[container.ts<br/>composition root]
    reg[register-modules.ts]
    shutdown[shutdown.ts]
  end
  config[config/<br/>typed, frozen AppConfig]
  subgraph plugins[plugins/ · cross-cutting, fastify-plugin]
    obs[observability]
    err[error-handler · RFC 9457]
    sec[security · helmet, CORS, rate limit]
    sw[swagger · OpenAPI]
  end
  subgraph modules[modules/ · one encapsulated plugin each]
    health[health]
    future[identity · users · access-control · applications<br/>resources · data-sources · datasets · analytics<br/>embedding · dashboards · audit<br/><i>Phases 2–4</i>]
  end
  shared[shared/<br/>errors · database · observability · resilience · http]

  main --> config & container & app & shutdown
  migrate --> config & shared
  app --> plugins & reg
  reg --> modules
  container --> modules & shared
  modules --> shared
  plugins --> shared
```

## Dependency rules

Each module is organised in layers. Dependencies point **inwards** only:

```mermaid
flowchart LR
  presentation --> application
  infrastructure --> application
  application --> domain
  presentation -.-> domain
  infrastructure -.-> domain
```

| Layer             | Contains                                                                       | May import                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `domain/`         | Entities, value objects, policies, invariants, domain errors. Pure TypeScript. | Same module's domain; `shared/errors`, `shared/domain`, `shared/types`                                                |
| `application/`    | Use cases, ports (interfaces), internal DTOs, transaction boundaries           | Same module's domain and application; other modules' `index.ts`; `shared/{errors,domain,types,resilience,pagination}` |
| `infrastructure/` | Repositories, Drizzle schemas, mappers, HTTP clients, adapters                 | Same module's inner layers; `shared/*`; `config/`; other modules' `index.ts`                                          |
| `presentation/`   | Routes, TypeBox schemas, handlers, module plugin                               | Same module's application/domain; `shared/*`; `config/`; other modules' `index.ts`                                    |
| `index.ts`        | The module's public interface                                                  | Its own layers                                                                                                        |

Additional rules:

- Domain and application code must not import frameworks or infrastructure libraries
  (Fastify, TypeBox, Drizzle, pg, ioredis, undici, jose, Azure SDKs, pino...).
- `shared/` never imports modules, plugins or bootstrap. Each `shared/<area>` has one clear
  responsibility; it is not a utilities bucket.
- Only `config/` (and the two entry points) read `process.env`.
- No import cycles.

All of the above are enforced by ESLint (`eslint-plugin-boundaries`, `import-x/no-cycle`,
`no-restricted-imports`, `no-restricted-properties`), so a violation fails CI.

Modules are only as deep as they need to be: `health` has no domain layer because it has no
business rules. Folders are created when there is code to put in them.

## 6. Request lifecycle

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant F as Fastify
  participant O as observability plugin
  participant S as security plugins
  participant H as route handler
  participant U as use case
  participant E as error handler
  C->>F: HTTP request
  F->>F: genReqId (reuse safe X-Request-ID or new UUID)
  F->>O: onRequest: correlation id, child logger, echo headers
  F->>S: CORS, rate limit, security headers
  Note over F: Phase 2: onRequest authenticate,<br/>preHandler authorize + resource access
  F->>F: schema validation (TypeBox + AJV, unknown fields rejected)
  F->>H: handler (no business logic)
  H->>U: execute(input, authorization context)
  U-->>H: result or AppError
  alt success
    H-->>F: DTO serialised with the response schema
  else error
    F->>E: AppError / framework error
    E-->>C: application/problem+json
  end
  F->>O: onResponse: one structured access log line
```

## 7. Target flows for analytics (Phases 3–4)

### Embedded Power BI report

```mermaid
sequenceDiagram
  autonumber
  participant W as React SPA
  participant A as API
  participant P as PostgreSQL
  participant K as Key Vault / Managed Identity
  participant B as Power BI REST API
  W->>A: POST /api/v1/resources/:id/embed (bearer token)
  A->>A: authenticate (issuer, audience, signature, expiry)
  A->>P: permission resources:embed + access to this resource?
  P-->>A: allowed (deny by default)
  A->>P: resource → report/workspace ids, RLS rules
  A->>K: service principal credential / token
  A->>B: GenerateToken (effective identity when RLS applies)
  B-->>A: short-lived embed token
  A->>P: audit log entry
  A-->>W: { embedUrl, reportId, embedToken, expiresAt }
  W->>B: render with the Power BI JS SDK (data never passes through the API)
```

### Custom visualisation backed by a dataset

```mermaid
sequenceDiagram
  autonumber
  participant W as React SPA
  participant A as API
  participant P as PostgreSQL
  participant R as DataProviderRegistry
  participant X as Provider adapter
  W->>A: POST /api/v1/resources/:id/query { filters }
  A->>A: authenticate
  A->>P: permission + resource access + data scope
  A->>P: resource → dataset → provider config (no SQL/DAX from the client)
  A->>R: resolve provider by registered type
  R->>X: execute(query with allowed filters, authorization context)
  X-->>A: raw rows (timeout, circuit breaker, bulkhead)
  A->>A: normalise to the versioned dataset contract
  A-->>W: { dataset_id, schema_version, columns, rows, metadata }
```

## 8. Cross-cutting decisions implemented in Phase 1

| Concern                              | Implementation                                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Configuration                        | Zod schema in `src/config`, validated at startup, deeply frozen; errors list variable names, never values                                                                                        |
| Errors                               | `shared/errors` taxonomy without HTTP codes; mapped to RFC 9457 in `plugins/error-handler.plugin.ts`; 5xx details never exposed                                                                  |
| Validation                           | TypeBox schemas; AJV with `removeAdditional: false` so unknown properties are rejected                                                                                                           |
| Logging                              | Pino JSON with `service`, `version`, `environment`, `request_id`, `correlation_id`, `endpoint` (route template), `http_method`, `http_status`, `duration_ms`, `error_code`; credentials redacted |
| Security headers / CORS / rate limit | helmet; exact-origin allow-list (no `*`); in-memory per-replica rate limit, probes exempt                                                                                                        |
| Health                               | `/health/live` (process only) and `/health/ready` (PostgreSQL); 503 without failure detail                                                                                                       |
| Database                             | One `pg` pool per process, TLS policy, server-side `statement_timeout` and `idle_in_transaction_session_timeout`                                                                                 |
| Migrations                           | Separate process with a PostgreSQL advisory lock; never at API startup                                                                                                                           |
| Shutdown                             | SIGTERM/SIGINT → stop accepting, drain, close pool; bounded by `SHUTDOWN_TIMEOUT_MS`                                                                                                             |

## 9. Security risks identified during the analysis

| Risk                                                                                                                      | Mitigation (phase)                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| The current frontend expects its own email/password auth with cookies, while this platform targets Entra ID bearer tokens | Decision D1 before Phase 2 (see roadmap). No custom auth is built without confirmation                                    |
| A shared Power BI service principal can see every row of a dataset                                                        | Effective identity / RLS mapping per user, enforced by the API (Phase 3–4, ADR-005)                                       |
| Cached query results leaking between users                                                                                | Cache keys include the effective authorization scope (ADR-010, Phase 5)                                                   |
| SSRF through configurable data sources                                                                                    | Providers registered in code, destinations allow-listed in PostgreSQL, no URLs/SQL/DAX from clients (ADR-006)             |
| IDOR/BOLA on resource ids                                                                                                 | Every protected operation checks permission **and** access to the specific resource (Phase 2)                             |
| Per-replica rate limit can be bypassed by spreading requests across replicas                                              | Acceptable for 2–10 replicas; shared store or Front Door WAF rules if needed (Phase 5–6)                                  |
| Supply chain                                                                                                              | Lockfile, pnpm `minimumReleaseAge`, build scripts allow-listed, actions pinned by SHA, Dependabot, audit, Trivy, gitleaks |
