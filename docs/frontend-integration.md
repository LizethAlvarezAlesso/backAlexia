# Frontend integration

How the React frontend (`frontAlexia`) talks to this API. Decisions: roadmap D2, D3, D9, D12,
D15; authentication: ADR-007.

## Topology

| Environment | Browser talks to                          | How `/api` reaches the API                                                |
| ----------- | ----------------------------------------- | ------------------------------------------------------------------------- |
| Development | Vite dev server (`http://localhost:5173`) | Vite proxy → `API_PROXY_TARGET` (default `http://localhost:3000`)         |
| Production  | One public origin (recommended, D15)      | Front Door routes `/` to the frontend and `/api` to the API (Phase 6/D10) |

The frontend calls relative URLs (`VITE_API_BASE_URL=/api/v1`), so session cookies are
first-party and no CORS is involved. `CORS_ALLOWED_ORIGINS` only matters when a client calls the
API from another origin.

Health probes (`/health/live`, `/health/ready`) and `/docs` are outside `/api` and are not
proxied: they are for infrastructure and developers, not for the browser application.

## Running both locally

```bash
# backAlexia
pnpm dev                     # http://localhost:3000 (OpenAPI at /docs/json)

# frontAlexia (.env: VITE_USE_MOCKS=false, VITE_API_BASE_URL=/api/v1)
pnpm dev                     # http://localhost:5173
```

## Contract

- **Types:** the API's route schemas produce the OpenAPI 3.1 document. The frontend runs
  `pnpm api:generate` (backend running locally) to regenerate
  `src/shared/api/generated/openapi.ts` and commits it. A breaking contract change therefore
  shows up as a TypeScript error in the frontend.
- **Paths:** `/api/v1/<kebab-case>`.
- **Errors:** RFC 9457 `application/problem+json`. The frontend branches on `code`, shows its own
  localised text, treats `detail` as technical English and surfaces `requestId` for support.
  Validation errors carry `errors: [{ field, message }]`.
- **Lists:** `page` (0-based), `pageSize`, `search` → `{ items, total }` (D3).
- **Requests:** `Content-Type: application/json` only when there is a body (Fastify rejects an
  empty JSON body with 400). State-changing requests send `X-XSRF-TOKEN` from the `XSRF-TOKEN`
  cookie (enforced from Phase 2).

## Authentication (ADR-014)

| Endpoint                   | Purpose                                                                         |
| -------------------------- | ------------------------------------------------------------------------------- |
| `POST /api/v1/auth/login`  | `{ email, password, rememberMe? }` (email or username) → session + cookies      |
| `GET /api/v1/auth/me`      | Current user and effective permissions; 401 when signed out                     |
| `POST /api/v1/auth/logout` | Revokes the session (needs `X-XSRF-TOKEN`) → 204                                |
| `GET /api/v1/users`        | `page` (0-based), `pageSize`, `search` → `{ items, total }`; `admin.users.read` |

Both responses of login and me have the shape `{ user, permissions, mustChangePassword }`.
Every route under `/api/v1` requires the session cookie except login. Tokens never reach the
browser: the frontend's in-memory access token and client-side refresh are unused. Error codes:
`INVALID_CREDENTIALS`, `ACCOUNT_LOCKED` (401), `ACCOUNT_NOT_ACTIVE`, `CSRF_TOKEN_INVALID`,
`ACCESS_DENIED` (403), `AUTHENTICATION_REQUIRED`, `SESSION_EXPIRED` (401).

## Module catalog and menu

`config.modules` drives the menu. A module is a **GROUP** (a parent, no route) or a **PAGE** (a
screen, top-level or inside a group). Clients send a `slug`, never a code or a route: the code is
the parent's code plus the slug (`configuracion.roles`) and the route is the code with slashes
(`/configuracion/roles`). Renaming or moving a module rewrites the codes, routes and permission
codes of everything inside it, in one SERIALIZABLE transaction with its `audit.events` row.

| Endpoint                      | Permission             | Notes                                                                                                             |
| ----------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/navigation`      | session only           | Menu of the signed-in user: active, visible pages they hold `<code>.access` for, and the groups that contain them |
| `GET /api/v1/modules`         | `admin.modules.read`   | `{ items, total }`, 0-based `page`, `search`, `type`; menu order                                                  |
| `POST /api/v1/modules`        | `admin.modules.manage` | A PAGE gets `<code>.access`, granted to the `administrator` role                                                  |
| `PATCH /api/v1/modules/{id}`  | `admin.modules.manage` | Type is immutable; platform modules (`isSystem`) only change name, description, icon, order                       |
| `DELETE /api/v1/modules/{id}` | `admin.modules.manage` | Removes its permissions and assignments; groups must be empty                                                     |

Icons are a fixed list (`MODULE_ICONS`, an enum in the OpenAPI document) that the frontend maps to
drawings. Nesting is limited to three levels; `api`, `auth` and `health` are reserved top-level slugs.

## Roles

- `GET /api/v1/roles` (`admin.roles.read`): `page`, `pageSize`, `search`, `status`
  (`ACTIVE`|`INACTIVE`); `{ items, total }`, platform roles first.
- `GET /api/v1/roles/:id` adds `permissionIds`. `GET /api/v1/roles/permission-catalog` lists the
  active permissions of active modules with `grantable`: whether the caller holds it.
- `POST`, `PATCH /:id` and `DELETE /:id` need `admin.roles.manage`. `permissionIds` is always the
  full set. The `code` is fixed at creation.
- Rules enforced by the server: nobody grants a permission they do not hold
  (`403 PERMISSION_NOT_GRANTABLE`); platform roles (`isSystem`) only change name and description
  (`422 ROLE_IS_SYSTEM`); a role somebody has cannot be deleted (`409 ROLE_IN_USE`). Every change is
  written to `audit.events` (`iam.role`).
- Assigning roles to people (`admin.roles.assign`) is not built yet.

## First run on a database created from alexia_postgresql_core.sql

```bash
psql -h localhost -U postgres -d postgres -v db=plantilla -f scripts/create-local-database.sql
pnpm db:baseline      # registers the baseline migration as already applied
pnpm db:migrate       # applies any later migration
pnpm user:create --email <email> --first-name <name> --last-name <surnames> --admin
```
