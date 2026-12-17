# Conceptual data model (PostgreSQL)

Status: **Proposed**. No tables exist yet; they are created by versioned migrations from Phase 2
onwards. Several points depend on pending decisions (roadmap D4 multi-organisation, D5 role
scope).

## Conventions

- `snake_case` tables and columns; Drizzle is configured with `casing: 'snake_case'`.
- `id integer GENERATED ALWAYS AS IDENTITY` primary keys, and `integer` foreign keys (core
  script revision of 2026-12-16). The API exposes them as JSON integers; they are never a
  substitute for authorization (each resource is still checked). UUID is kept only for
  correlation (`request_id`) and the session token family. Stable `code` columns for things
  referenced from config.
- `timestamptz` everywhere, stored in UTC.
- Audit columns where they help: `created_at`, `updated_at`, `created_by`, `updated_by`.
  `is_active` only where deactivation is a business concept (users, applications, resources),
  not as a blanket soft delete.
- JSONB only for flexible, schema-validated configuration (with a `config_version`).
- No credentials in PostgreSQL: data sources keep a **Key Vault secret reference**.

## Entity-relationship diagram

```mermaid
erDiagram
  users ||--o{ external_identities : "signs in with"
  users ||--o{ user_roles : has
  roles ||--o{ user_roles : "granted via"
  applications ||--o{ user_roles : "scopes (nullable = global)"
  roles ||--o{ role_permissions : includes
  permissions ||--o{ role_permissions : "part of"
  applications ||--o{ application_modules : contains
  applications ||--o{ resources : exposes
  application_modules ||--o{ resources : groups
  resources ||--o{ resource_grants : "accessible through"
  roles ||--o{ resource_grants : receives
  data_sources ||--o{ datasets : provides
  datasets ||--o{ resources : "backs (optional)"
  dashboards ||--o{ dashboard_widgets : contains
  resources ||--o{ dashboard_widgets : "rendered by"
  applications ||--o{ dashboards : owns
  users ||--o{ user_preferences : has
  users ||--o{ audit_logs : "acts in"

  users {
    int id PK
    text display_name
    citext email "contact only, never the identity key"
    boolean is_active
    timestamptz last_login_at
  }
  external_identities {
    int id PK
    int user_id FK
    text provider "entra_id, ..."
    text issuer
    text tenant_id "nullable"
    text subject "stable provider id (oid/sub)"
  }
  roles {
    int id PK
    text code UK
    text name
    boolean is_system
  }
  permissions {
    int id PK
    text code UK "resources:read, users:create..."
    text description
  }
  user_roles {
    int user_id FK
    int role_id FK
    int application_id FK "null = platform-wide"
    timestamptz expires_at "nullable, time-boxed grants"
  }
  role_permissions {
    int role_id FK
    int permission_id FK
  }
  applications {
    int id PK
    text code UK
    text name
    boolean is_active
  }
  application_modules {
    int id PK
    int application_id FK
    text code
  }
  resources {
    int id PK
    text code UK
    int application_id FK
    int module_id FK "nullable"
    text resource_type
    text render_type "embedded, bar_chart, table, kpi..."
    int dataset_id FK "nullable"
    jsonb display_config "visual only, versioned schema"
    text required_permission "e.g. resources:read"
    boolean is_active
  }
  resource_grants {
    int resource_id FK
    int role_id FK
    jsonb data_scope "row-level filters / RLS roles"
  }
  data_sources {
    int id PK
    text code UK
    text provider_type "postgresql, powerbi, fabric_warehouse, rest"
    jsonb connection_config "non-secret settings, allow-listed host"
    text secret_ref "Key Vault secret name"
    boolean is_active
  }
  datasets {
    int id PK
    text code UK
    int data_source_id FK
    text schema_version
    jsonb query_definition "server-side only: parameterised query / DAX / report ids"
    jsonb allowed_filters
  }
  dashboards {
    int id PK
    int application_id FK
    text code
  }
  dashboard_widgets {
    int id PK
    int dashboard_id FK
    int resource_id FK
    int position
    jsonb layout
  }
  user_preferences {
    int user_id FK
    text key
    jsonb value
  }
  audit_logs {
    bigint id PK "identity; append-only"
    timestamptz occurred_at
    int actor_user_id FK "nullable for system actions"
    text action
    text target_type
    text target_id
    text outcome "allowed, denied, failed"
    text request_id
    jsonb details "no secrets, minimal PII"
  }
```

## Simplifications proposed against the initial list

| Initial table             | Proposal                                                                                    | Reason                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `application_access`      | Derived from `user_roles.application_id`                                                    | One grant mechanism instead of two that can disagree; revoking a role revokes access                               |
| `resource_permissions`    | `resources.required_permission` + `resource_grants`                                         | Separates _what action_ (permission code) from _which resource_ (grant), the two checks required against IDOR/BOLA |
| `resource_configurations` | `resources.display_config` (visual) and `datasets.query_definition` (provider, server-only) | Keeps provider internals out of anything that could reach the browser                                              |
| `dataset_queries`         | Merged into `datasets.query_definition` until a dataset needs several queries               | YAGNI                                                                                                              |

## Key constraints and indexes (first pass)

- `external_identities`: `UNIQUE (issuer, subject)`; index on `user_id`. Email is never used to
  link identities.
- `user_roles`: unique on `(user_id, role_id, application_id)` with `NULLS NOT DISTINCT`;
  index on `(user_id)` for permission resolution.
- `role_permissions`: PK `(role_id, permission_id)`.
- `resources`: index on `(application_id) WHERE is_active`.
- `resource_grants`: PK `(resource_id, role_id)`; index on `role_id`.
- Foreign keys: `ON DELETE RESTRICT` by default (catalog entries are deactivated, not deleted);
  `CASCADE` only for pure join tables (`role_permissions`, `user_roles`, `resource_grants`).
- `audit_logs`: append-only (no UPDATE/DELETE grants for the app role), index on
  `(occurred_at)` and `(actor_user_id, occurred_at)`; monthly partitioning once volume justifies it.

## Revocation

Permissions are resolved from PostgreSQL on each request (optionally cached for seconds with
explicit invalidation, Phase 5). Disabling a user, removing a role or a grant takes effect on
the next request, independent of token lifetime. If PostgreSQL cannot be reached, protected
operations are rejected (fail closed).

## Security groups (migration 0002)

Optional delegated administration: `iam.security_groups`, members, delegated administrators and
the catalog of roles and permissions each group may grant; `group_id` on roles and on
assignments (`NULL` = global, unique with `NULLS NOT DISTINCT`). Rules, guards, cost and
rollback: [delegated administration](delegated-administration.md) and
[ADR-015](../adr/ADR-015-delegated-administration-security-groups.md).

## Multi-organisation

Not assumed. If decision D4 requires it, an `organizations` table and an `organization_id` on
tenant-owned rows (users, applications, data sources, audit) would be introduced, with the
authorization context carrying the organisation and every repository filtering by it.
