# ADR-015: Global administration and delegated administration with security groups

- Status: Proposed (Phase 1 implemented on 2026-12-16; pending acceptance by the platform owners)
- Date: 2026-12-16
- Related: [ADR-004](ADR-004-postgresql-authorization-source-of-truth.md),
  [ADR-014](ADR-014-hybrid-authentication.md)

## Context

The template serves many systems. Some need to let a person administer the access of a subset of
users (a team, a plant, a client) without becoming an administrator of the whole platform. Others
never need it. A database of the first consuming system already had a hand-written group
structure (`iam.security_groups`, `group_members`, `group_admins`, `group_roles`,
`group_permissions`, `group_id` on roles and assignments) while the code still assumed one global
scope: the access repository used `ON CONFLICT` targets that no longer existed and could delete
group assignments, and two TypeScript copies of the permission rules ignored `group_id`.

## Decision

1. **Groups are optional and generic.** A security group is a named set of members with a
   catalog of roles and permissions. No departments, areas, companies, branches or org charts;
   nothing in the core depends on a client or a group name. A system with no groups behaves
   exactly as before.
2. **Global administrator = the protected `administrator` role through a current global
   assignment** (`group_id IS NULL`, role active, system and global, user `ACTIVE`, inside its
   validity window): `iam.is_global_administrator(user_id)`. No new `SYSTEM_ADMIN` role. Holding
   `admin.*` permissions is authorization for operations, not this status. Only a global
   administrator gives or takes the `administrator` role, or changes the account, roles or
   exceptions of someone who holds it (users and access APIs: `GLOBAL_ADMINISTRATOR_PROTECTED`,
   `GLOBAL_ADMINISTRATOR_REQUIRED`). The "at least one must remain" rule counts only permanent
   global administrators (`iam.is_permanent_global_administrator`: no `valid_until`), because a
   time-limited assignment would lapse later with no change to block.
3. **PostgreSQL is the single source of truth for authorization.** `iam.has_permission` decides
   every permission (global grants, group grants, validity windows, active modules, DENY wins);
   `iam.get_effective_permissions(user_id)` lists them by calling it for every active
   permission; `iam.can_manage_group(user_id, group_id)` decides delegated administration. The
   backend calls these functions through one reader (`EffectivePermissionReader`, auth module)
   and keeps no copy of the rules. No cache in this phase.
4. **Group grants never reach administration:** `admin.%` permissions and system roles are ignored
   when they come from a group, and a delegated administrator gets no global permission. A global
   DENY always wins. Only global administrators set, turn into or lift a global DENY (enforced
   since Phase 1); delegates create ALLOW only (Phase 2).
5. **Global access screens manage global access only.** Every read and write of
   `iam.user_roles`/`iam.user_permissions` from the global APIs filters `group_id IS NULL` and
   upserts on the `*_scope_unique` constraints (`UNIQUE NULLS NOT DISTINCT (user_id, role_id |
permission_id, group_id)`), so the global row is unique and group rows are never touched.
   Custom roles of a group (`roles.group_id NOT NULL`) are invisible to the global role APIs.
6. **Defense in depth in the database, not authorization in triggers.** Triggers reject what is
   structurally invalid whoever writes it: group roles assigned globally (AL002), system roles in
   a group (AL002), custom roles of another group (AL002), custom-role permissions outside the
   group catalog or under `admin.%` (AL002), a group code change (AL003), and losing the last
   active global administrator by any path — assignment delete or expiry, role change or
   deactivation, user suspension (AL001). Every statement that can change who is a global
   administrator first takes an advisory lock (statement-level `BEFORE` trigger, before any row
   is locked); the deferred check at commit then locks the administrator rows it reads
   (`FOR SHARE`), so a transaction whose snapshot is older than a concurrent commit fails with
   40001 (retried) instead of approving the change. Covered for READ COMMITTED, REPEATABLE READ,
   SERIALIZABLE and their mixes. Group assignments to non-members are impossible by composite foreign keys. Who may do
   what stays in the application.
7. **Module visibility is a backend rule.** The menu shows `admin.security_groups` to holders of
   `admin.security_groups.access` **or** to a current delegated administrator of an active group.
   Visibility is not authority: every group operation checks `can_manage_group` for that group.
8. **Transactions:** SERIALIZABLE with bounded retries (3 attempts, random back-off) on
   serialization failures and deadlocks (`src/shared/database/serializable.ts`). Successful
   changes are audited in the same transaction; denied attempts (HTTP 403 of an authenticated
   person) are recorded by a separate autocommit statement after the rollback, with only user id,
   error code, method, route template, IP and request id.

## Alternatives considered

- **A new `SYSTEM_ADMIN` role:** rejected; it duplicates `administrator` and needs a data
  migration in every installed system.
- **Keep resolving permissions in TypeScript:** rejected; two copies already diverged.
- **All authorization in triggers or row-level security:** rejected; error messages, audit and
  per-request context belong in the application, and RLS would affect every query of the shell.
- **Permission cache:** postponed until a measured need (see Cost).

## Consequences

- **Cost.** `get_effective_permissions` runs `has_permission` once per active permission
  (catalog size, ~30 today), each a handful of index lookups; one round trip per request that
  needs the whole list (`/auth/me`, navigation, grantable checks). A route guard calls
  `has_permission` once. It grows with the catalog, not with users. Revisit with measurements if
  the catalog reaches hundreds of permissions.
- **Behavior changes:** the global role and access screens no longer show custom roles of a
  group; only a global administrator can manage a global administrator's account; the
  administrator bootstrap renews an expired or time-limited global assignment.
- **Compatibility:** code older than migration 0002 is incompatible with the new constraints
  (it upserts on `(user_id, role_id)`). Deploy the code and the migration together; see the
  rollback notes in [delegated administration](../architecture/delegated-administration.md).
- Phase 3 (frontend) builds on these rules.

## Phase 2: group administration API

Module `security-groups` (`/api/v1/security-groups`). Decisions taken when Phase 2 was approved:

- **Only global administration adds or removes members** (`admin.security_groups.manage`) and
  defines the catalog; appointing delegates needs `admin.security_groups.delegate`. A delegate
  manages the access of existing members only. A delegate must be a member (the
  `group_admins → group_members` foreign key); removing the member removes the appointment.
- **Delegates create custom roles** limited to the group catalog. The code is
  `<group code>.<code>`; the role, its permissions and its place in the catalog are created in one
  transaction. Custom roles are deactivated, never deleted, and do not appear in the global role
  screens.
- **Removing a member** removes their roles, exceptions and appointment in that group (cascade),
  never their global access; the audit event keeps what they had.
- A person may belong to several groups.
- Authorization: each route authorizes the action **and** the group in `preHandler` (read: global
  read permission or delegate of that group; administer: manage permission or delegate of that
  group). An inactive group, an expired appointment or a non-active delegate grants nothing.
- Inside a group: nobody edits their own access; only a global administrator changes a global
  administrator, or sets, changes or lifts a DENY; a permission leaving the catalog leaves the
  group's custom roles and exceptions.
- Every write is SERIALIZABLE with retries, audited (`security_group.*`, entity
  `iam.security_group`) and raises `permissions_version` of the people affected; denied attempts
  are recorded by the Phase 1 recorder.

## Amendment (2026-12-18, Proposed): delegates create accounts and remove members

Approved by the product owner on 2026-12-18; it replaces the Phase 2 rule "only global
administration adds or removes members" as follows. Groups still never grant platform
administration.

- **Create an account in the group** (`POST /api/v1/security-groups/{groupId}/members/new`,
  action `administer`): global administration or a current delegated administrator of the
  (active) group creates a new ACTIVE account with a temporary password that must be replaced at
  the first sign-in. The account and its membership are written in **one SERIALIZABLE
  transaction** by the auth module's user creation (same validation, password policy and
  hashing), audited as `user.created` (entity `auth.user`) and `security_group.member_added`
  (entity `iam.security_group`, `accountCreated: true`). The account gets no roles: access is
  assigned afterwards from the group catalog.
- **Delegates never browse the user directory** and never add existing people (adding an existing
  user stays `manage`). When the email or username is taken a delegate receives a generic
  `409 MEMBER_ACCOUNT_NOT_CREATED`, so they cannot learn which accounts exist in other areas;
  global administration keeps the specific `USER_ALREADY_EXISTS`.
- **Remove a member** is now `administer`. A delegated administrator removes ordinary members
  only: not themselves (`DELEGATE_CANNOT_REMOVE_SELF`), not another delegated administrator of
  the group (`DELEGATE_CANNOT_REMOVE_ADMINISTRATOR`), not a global administrator
  (`GLOBAL_ADMINISTRATOR_REQUIRED`). The cascade is unchanged (that group's roles, exceptions and
  appointment); the account and global access are untouched.
- **Unchanged:** delegates cannot suspend, reactivate, delete or reset the password of an account,
  appoint delegates, grant `admin.*` permissions or platform roles, or set a DENY. People who are
  only members, without the security groups permissions or an appointment, see nothing of the
  module.

Consequences: a delegate can create accounts at will inside their groups (audited; IT can suspend
them). The checks that protect administrators on removal run before the removal transaction: an
appointment made concurrently in between is a narrow race accepted for now.
