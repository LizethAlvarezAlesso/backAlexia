# ADR-018: Notifications module (in-app first)

- Status: Proposed (phase 1b approved 2026-12-22; phase 1c implemented, pending approval)
- Date: 2026-12-22

## Context

People need to learn about changes to their own access (roles, security groups) without asking an
administrator. The draft script `notifications_v2.sql` was reviewed and replaced by
[the technical proposal](../architecture/notifications-proposal.md). Platform events
([ADR-016](ADR-016-platform-domain-events-outbox.md)) and the worker
([ADR-017](ADR-017-background-worker.md)) already exist. The platform owner fixed the scope: one
application, no `application_id`, no `tenant_id`/`organization_id` while roadmap D4 is open,
integer identity keys, in-app channel only for now.

## Decision

- **Module `notifications`** with its own PostgreSQL schema (`pgSchema('notifications')`,
  migration `0007_notifications.sql`): `notification_types`, `notification_rules`,
  `notification_rule_recipients` (one row per target, exactly one target column by kind, checked
  in the database), `notifications` and `notification_recipients`.
- **Observer of platform events.** The consumer `notifications.in_app` subscribes to
  `iam.user_roles.changed`, `iam.security_group_member.added` and
  `iam.security_group_admin.appointed`. The event type constants belong to the producing modules
  (`permissions`, `security-groups`) and are imported through their `index.ts`.
- **Recipients resolved when the event is processed**, inside the consumption's transaction, by
  one Strategy per kind: `USER`, `ROLE` (global current assignments of an active role), `PERMISSION`
  (`iam.has_permission`, the single source of truth), `SECURITY_GROUP` (members of an active
  group), `EVENT_SUBJECT` (`payload.subjectUserId`) and `EVENT_ACTOR`. Only `ACTIVE` users receive
  anything. The lookups are an `auth` port (`AccessHolderDirectory`), so the notifications module
  never queries IAM tables itself.
- **Rendered once, immutable.** Title and body are rendered from the type's plain-text templates
  (`{{placeholder}}`, values from the payload only: strings, numbers, lists of strings) and
  stored. A missing value is a non-retryable failure (`TEMPLATE_VALUE_MISSING`). Templates live on
  the type until a second channel or locale exists.
- **Idempotent.** `deduplication_key = <event id>:<type code>` is unique, and
  `(notification_id, user_id)` is unique, so redeliveries create nothing new.
- **Retention of events never deletes an inbox:** `source_event_id` is `ON DELETE SET NULL`.
- **The inbox is the person's own data.** Every query filters by the session user; another
  person's notification answers 404. Permission `notifications.access` (module `notifications`,
  not shown in the menu) is granted by the migration to every global role that exists, stays
  revocable with a DENY exception and is delegable through security groups (not `admin.*`).
- The code of a type never changes (trigger, `AL005`).
- **Producers (phase 1c).** The repositories that make the change publish its event through the
  `DomainEventPublisher` port, in the same serializable transaction as the change and its audit
  row; the idempotency key is `<event type>:<audit event id>`, so a retried transaction never
  duplicates an event. Only real changes publish:
  - `iam.user_roles.changed`: `PUT /permissions/users/:userId/roles` when the global roles
    differ; payload `{ subjectUserId, roleNames }` (names after the change). Roles inside a
    group (`PUT /security-groups/:groupId/members/:userId/roles`) do not publish it yet.
  - `iam.security_group_member.added`: `PUT /security-groups/:groupId/members/:userId` when
    the person was not a member; payload `{ subjectUserId, groupId, groupName }`. An account
    created inside a group (`POST /security-groups/:groupId/members/new`) does not publish it:
    the person learns it from whoever created the account.
  - `iam.security_group_admin.appointed`: `PUT /security-groups/:groupId/admins/:userId` when
    the person was not a current delegated administrator (renewing the end date is not news);
    payload `{ subjectUserId, groupId, groupName, validUntil }`.

## Consequences

- Adding a notification for an existing event is a data change (type + rule), not a deploy;
  adding a new event needs a producer, a subscription and a type.
- A consumer added later does not receive old events (ADR-016 trade-off).
- Roles created after the migration do not get `notifications.access` automatically; it is
  granted from "Permisos por rol" like any other permission.
- Notification retention (proposal: 180 days) is not implemented yet; inboxes grow until it is.
- The frontend (phase 1d), administration screens (phase 2) and push (phase 3, separate ADR)
  are out of this decision's implementation so far.
