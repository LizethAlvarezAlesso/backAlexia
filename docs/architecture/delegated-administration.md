# Delegated administration with security groups

Decision record: [ADR-015](../adr/ADR-015-delegated-administration-security-groups.md).
Phase 1 delivers the database model, the authorization rules and the fixes of the global access
code. Phase 2 adds the group-management API (module `security-groups`, contract in
[frontend integration](../frontend-integration.md#security-groups)). No frontend change yet
(Phase 3).

## Model (migration `0002_security_groups`)

| Object                                                                                         | Purpose                                                                                            |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `iam.security_groups`                                                                          | Optional group: `code` (unique, immutable), `name`, `is_active`.                                   |
| `iam.group_members`                                                                            | Who belongs to a group. PK `(group_id, user_id)`.                                                  |
| `iam.group_admins`                                                                             | Delegated administrators, with a validity window.                                                  |
| `iam.group_roles` / `iam.group_permissions`                                                    | The catalog a group may grant.                                                                     |
| `iam.roles.group_id`                                                                           | `NULL` = global role; otherwise a custom role owned by one group.                                  |
| `iam.user_roles` / `iam.user_permissions`                                                      | `id` identity PK, `group_id` (`NULL` = global), `*_scope_unique NULLS NOT DISTINCT`.               |
| Composite FKs                                                                                  | A group assignment needs the person to be a member and the role/permission in the catalog.         |
| `iam.has_permission`                                                                           | The only permission rule (global + group grants, validity, active modules, DENY wins).             |
| `iam.get_effective_permissions`                                                                | Every permission `has_permission` grants now, ordered by code.                                     |
| `iam.can_manage_group` / `iam.is_global_administrator`                                         | Delegation and global administration.                                                              |
| `iam.is_permanent_global_administrator`                                                        | Global administrator whose assignment never expires: the ones that keep the platform administered. |
| Triggers `check_scope`, `keep_code`, `lock_global_administrators`, `keep_global_administrator` | Defense in depth (SQLSTATE AL001–AL003), see ADR-015.                                              |
| Module `admin.security_groups` + 4 permissions                                                 | `access`, `read`, `manage`, `delegate`; shown in the menu by migration `0003` (Phase 3 screen).    |

The migration is written by hand (`drizzle-kit` cannot express triggers, functions or
`NULLS NOT DISTINCT` upgrades). The Drizzle mapping in
`src/modules/auth/infrastructure/persistence/schemas/iam.schema.ts` mirrors the tables so the
snapshot stays faithful; triggers and functions live only in the SQL.

### How the migration treats an existing database

- **No groups yet:** tables and columns are added; existing assignments keep their rows and become
  global (`group_id NULL`); the old composite primary keys are replaced by `id` + the scope
  uniques. No row is deleted or rewritten.
- **Structure applied by hand:** every column (type, nullability, default, identity), constraint
  (`pg_get_constraintdef`), index, trigger and function body is compared with the expected
  definition. Equal objects are left as they are.
- **Any difference** (same name, other definition; or existing rows that break the new rules)
  raises SQLSTATE `AL900` with the object named, and the whole migration rolls back. Nothing is
  dropped or "fixed" automatically: review the object by hand and decide.
- `has_permission` is replaced only when its body is the baseline one or the expected one; any
  other body stops the migration.

Tests: `tests/integration/security-groups-migration.test.ts` covers a fresh install, an upgrade
with data, a structure applied by hand and a mismatch (AL900 + rollback). The three paths produce
the same catalog fingerprint.

## Authorization cost

- Route guard: one `SELECT iam.has_permission($user, $code)` per protected request.
- `/auth/me`, navigation, grantable checks: one `SELECT … FROM iam.get_effective_permissions($user)`,
  which evaluates `has_permission` once per active permission (about 30 today; each a few index
  lookups on primary keys and `*_group_idx`). Navigation adds one `can_manage_group` probe.
- No cache. Changes take effect on the next request.

## Applying it to an installed system

1. **Back up first** (logical dump of the database, or a provider snapshot). The repository has no
   backup tool; use the one of the hosting platform.
2. Deploy the code of this phase and run `pnpm db:migrate` once, before the new API version takes
   traffic. The migrator holds an advisory lock and runs the migration in one transaction.
3. If it stops with `AL900`, nothing changed: read the message, compare the named object with
   the expected definition in `drizzle/0002_security_groups.sql`, and decide by hand.
4. Check at least one active global administrator exists:
   `SELECT u.id, u.email FROM auth.users u WHERE iam.is_global_administrator(u.id);`

## Rollback

Reverting the code alone is **not** enough and is unsafe: code older than this phase upserts on
`(user_id, role_id)` constraints that no longer exist (it fails) and its delete of global roles
would also delete group assignments.

- **Preferred: roll forward.** Fix the problem in a new version; the schema stays.
- **If the previous version must run again:**
  1. Freeze access administration (no role, exception or group changes) and, if groups are in use,
     deactivate them (`UPDATE iam.security_groups SET is_active = false`) so no group grant
     applies while the old code runs; it does not know about groups.
  2. Keep every table and row. Do **not** drop tables, columns or the scope uniques: they hold the
     group assignments to restore later.
  3. The old code's global-role screens will fail on save (missing `ON CONFLICT` targets). Keep
     them frozen until the new version is back; sign-in and reading keep working because
     `has_permission` still answers.
  4. Functions and triggers can be restored safely at any time by re-running the body of
     `drizzle/0002_security_groups.sql` in a transaction (it is idempotent and verifies before it
     changes anything).
- **Full restore** from the backup of step 1 is the only way back to the exact previous state; it
  loses every change made after the backup.
- Never disable `keep_global_administrator` without first checking that another active global
  administrator exists.

## Manual validation (on a test database, never on a production system)

1. `pnpm db:migrate` on a copy of the database; then re-run it: "no pending migrations".
2. `SELECT code FROM iam.get_effective_permissions(<admin id>);` lists every permission,
   including the four `admin.security_groups.*`.
3. In the app, as a global administrator: change roles and exceptions of a user; check
   `SELECT * FROM iam.user_roles WHERE user_id = <id>` keeps a single row per role with
   `group_id NULL`.
4. Create a group, a member and a group role by SQL (see the integration test for the
   statements); `get_effective_permissions(<member>)` shows the group permissions; deactivate the
   group and they disappear.
5. Try `UPDATE auth.users SET status = 'SUSPENDED' WHERE id = <only admin>;` — fails with
   `AL001`.
6. Sign in as a user with `admin.users.*` but without the `administrator` role and try to suspend
   an administrator: 403 `GLOBAL_ADMINISTRATOR_PROTECTED`, and a row
   `action = 'authorization.denied'` appears in `audit.events`.
7. As that same user (even holding every `admin.*` permission), try in Permisos to give the
   `administrator` role, to change the roles or exceptions of a global administrator, or to set
   or lift a DENY: 403 `GLOBAL_ADMINISTRATOR_REQUIRED`.
8. As a global administrator, offer a role nobody holds to a group (SQL) and try to delete it:
   409 `ROLE_IN_USE_BY_GROUP`; same for a permission in a group catalog:
   409 `PERMISSION_IN_USE_BY_GROUP`.
