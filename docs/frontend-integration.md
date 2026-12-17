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

| Endpoint                     | Purpose                                                                    |
| ---------------------------- | -------------------------------------------------------------------------- |
| `POST /api/v1/auth/login`    | `{ email, password, rememberMe? }` (email or username) → session + cookies |
| `GET /api/v1/auth/me`        | Current user and effective permissions; 401 when signed out                |
| `POST /api/v1/auth/logout`   | Revokes the session (needs `X-XSRF-TOKEN`) → 204                           |
| `POST /api/v1/auth/password` | `{ currentPassword, newPassword }` → 204; closes the other sessions        |

Both responses of login and me have the shape `{ user, permissions, mustChangePassword }`.
Every route under `/api/v1` requires the session cookie except login. Tokens never reach the
browser: the frontend's in-memory access token and client-side refresh are unused. Error codes:
`INVALID_CREDENTIALS`, `ACCOUNT_LOCKED` (401), `ACCOUNT_NOT_ACTIVE`, `CSRF_TOKEN_INVALID`,
`ACCESS_DENIED` (403), `AUTHENTICATION_REQUIRED`, `SESSION_EXPIRED` (401).

While `mustChangePassword` is true (a temporary password set by an administrator), every route
except `GET /auth/me`, `POST /auth/logout` and `POST /auth/password` answers 403
`PASSWORD_CHANGE_REQUIRED`; the front redirects to `/auth/change-password`. Changing it answers 400
`CURRENT_PASSWORD_INVALID` (wrong current password) or `PASSWORD_POLICY_VIOLATION` (fewer than 12
characters, or the same password).

## Users

| Endpoint                                  | Permission                    | Purpose                                                                                                                                                                                                                         |
| ----------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/users`                       | `admin.users.read`            | `page` (0-based), `pageSize`, `search`, `status`, `sort`, `order` → `{ items, total }`                                                                                                                                          |
| `GET /api/v1/users/{id}`                  | `admin.users.read`            | Detail (`mustChangePassword`, `activeSessions`); 404 if deleted                                                                                                                                                                 |
| `POST /api/v1/users`                      | `admin.users.create`          | `{ firstName, lastName, email, username, temporaryPassword, roleIds? }` → 201, ACTIVE. `roleIds` also needs `admin.roles.assign`; only active roles whose permissions you hold; user and roles are saved together or not at all |
| `PATCH /api/v1/users/{id}`                | `admin.users.update`          | Any of `firstName`, `lastName`, `email`, `username`                                                                                                                                                                             |
| `PUT /api/v1/users/{id}/status`           | `admin.users.suspend`         | `{ status: ACTIVE \| SUSPENDED \| INACTIVE }`; leaving ACTIVE closes sessions                                                                                                                                                   |
| `PUT /api/v1/users/{id}/password`         | `admin.users.update`          | `{ temporaryPassword }`; must be changed at next sign-in, closes sessions                                                                                                                                                       |
| `POST /api/v1/users/{id}/revoke-sessions` | `admin.users.revoke_sessions` | → `{ revoked }`                                                                                                                                                                                                                 |
| `DELETE /api/v1/users/{id}`               | `admin.users.delete`          | Logical delete → 204                                                                                                                                                                                                            |

Deletion is logical: the row stays with status `DELETED`, its sessions close, its roles and
exceptions end, and it is no longer listed or readable (404). A deleted user answers login exactly
like an unknown one (`INVALID_CREDENTIALS`) and still reserves its email and username.
Migration `0001_users_logical_delete` adds `DELETED` to the status check and grants
`admin.users.delete` to `administrator`.

Nobody suspends, deletes, resets the password of or signs out their own account (403
`OWN_ACCOUNT_ACTION_FORBIDDEN`; editing your own name, email or username is allowed), nor acts on
someone holding permissions they lack (403 `USER_MORE_PRIVILEGED`). The last active administrator
cannot be suspended or deleted (409 `LAST_ADMINISTRATOR`). Other codes: `USER_ALREADY_EXISTS`
(409), `USER_NOT_FOUND` (404), `USER_CONCURRENT_CHANGE` (409), `PASSWORD_POLICY_VIOLATION` (400).
Every change is written to `audit.events` (`auth.user`, never with passwords).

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
- Roles are given to people from `/permissions/users/{userId}/roles` (see below).

## Permissions

A permission is one action on one module: `<module code>.<action>` (`admin.users.create`). The
front maps it to `users:create`. Access follows `iam.has_permission`: a current DENY exception wins;
otherwise a current ALLOW exception or an active role grants it; the module and its ancestors must
be active.

- Catalog (`admin.permissions.read` / `manage`): `GET /api/v1/permissions`, `POST`
  (`moduleId`, `action`, `name`, `description`), `PATCH /:id`, `DELETE /:id`. Actions belong to
  modules with a screen; `access` comes with the module. A new permission is granted to the
  `administrator` role at once, so administrators always hold everything. Platform permissions
  only change name and description.
- By role: `GET /api/v1/permissions/role-matrix` returns roles and grants; change a role with
  `PATCH /api/v1/roles/{id}` (`permissionIds`, full set).
- By person: `GET /api/v1/permissions/users/{userId}` (roles, exceptions, the effective result and
  what the caller may change). `PUT .../roles` (`admin.roles.assign`) sets the roles;
  `PUT|DELETE .../exceptions/{permissionId}` (`admin.permissions.assign`) sets or removes an
  ALLOW/DENY exception with a reason and optional `validUntil`. These answer the updated view.
- Server rules: nobody edits their own access (`403 OWN_ACCESS_NOT_EDITABLE`); only permissions
  and roles the caller holds can be granted or denied (`PERMISSION_NOT_GRANTABLE`,
  `ROLE_NOT_GRANTABLE`); the last active administrator keeps the role (`409 LAST_ADMINISTRATOR`).
  Every change is audited and raises `auth.users.permissions_version`.

## Security groups

Optional delegated administration (ADR-015). The front screen `/admin/security-groups` (Phase 3,
first delivery) covers groups, members and delegates; catalog, custom roles, member access and audit
come next. Base path `/api/v1/security-groups`; lists return
`{ items, total }` with 0-based `page`. Who may call what:

| Action      | Rule                                                                               |
| ----------- | ---------------------------------------------------------------------------------- |
| list / read | `admin.security_groups.read` (every group) or delegate of the group (their groups) |
| manage      | `admin.security_groups.manage`: groups, catalog, members                           |
| delegate    | `admin.security_groups.delegate`: appoint or remove delegates                      |
| administer  | manage permission or delegate of the group: custom roles, member access            |

- Groups: `GET` (with `status`, `search`, `sort` = `name|code|memberCount|adminCount|createdAt|status`, `order` = `asc|desc`; each item has `administeredByMe` and `capabilities` `{ canManage, canDelegate, canAdminister, canSetDeny }`, which the screens use to show actions; the server still checks every request), `POST` (`code`,
  `name`, `description`; the code never changes), `GET|PATCH /{groupId}` (`name`,
  `description`, `isActive`).
- Catalog options (manage): `GET /catalog-options`, every role and permission a catalog may hold. Catalog permissions carry `modulePath` (the module and its ancestors, root first) to draw the real hierarchy.
- Group audit (read): `GET /{groupId}/audit` (paged, newest first: `action`, `actor`, `subject`, `createdAt`). A person's groups (`admin.security_groups.read`): `GET /memberships/{userId}`.
- Member permissions (read): `GET /{groupId}/members/{userId}/permissions`, one item per catalog permission: `effective` (from `iam.has_permission`), `roleIds` and `exception` of this group, `grantedOutsideGroup` and `blockedOutsideGroup` (access outside the group is never detailed). Members carry `username` and `roleIds`.
- Catalog: `GET|PUT /{groupId}/catalog` (`roleIds`, `permissionIds`; never `admin.*` or
  protected roles).
- Members: `GET /{groupId}/members`, `PUT|DELETE /{groupId}/members/{userId}` (204).
- Delegates: `GET /{groupId}/admins`, `PUT /{groupId}/admins/{userId}` (`validUntil` optional;
  must be a member, `422 GROUP_ADMIN_NOT_MEMBER`), `DELETE`.
- Custom roles: `GET|POST /{groupId}/roles`, `PATCH /{groupId}/roles/{roleId}` (catalog
  permissions only; the code becomes `<group code>.<code>`).
- Member access: `GET /{groupId}/members/{userId}/access`, `PUT .../roles` (`roleIds`),
  `PUT|DELETE .../exceptions/{permissionId}` (`effect`, `reason`, `validUntil`).
- Server rules: `403 OWN_ACCESS_NOT_EDITABLE`; `403 GLOBAL_ADMINISTRATOR_REQUIRED` for DENY and
  for a global administrator's access; `404 MEMBER_NOT_FOUND`, `PERMISSION_NOT_IN_CATALOG`;
  `409 SECURITY_GROUP_ALREADY_EXISTS`, `ROLE_ALREADY_EXISTS`, `SECURITY_GROUP_CONCURRENT_CHANGE`
  (retry). Delegates see `admin.security_groups.access` in the menu while their group is active.

## First run on a database created from alexia_postgresql_core.sql

```bash
psql -h localhost -U postgres -d postgres -v db=plantilla -f scripts/create-local-database.sql
pnpm db:baseline      # registers the baseline migration as already applied
pnpm db:migrate       # applies any later migration
pnpm user:create --email <email> --first-name <name> --last-name <surnames> --admin
```
