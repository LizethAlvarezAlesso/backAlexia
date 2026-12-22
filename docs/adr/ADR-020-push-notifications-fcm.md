# ADR-020: Push notifications with Firebase Cloud Messaging

- Status: Proposed (2026-12-22). Nothing implemented, installed or provisioned.
- Date: 2026-12-22

## Context

Phase 1 delivers notifications to the in-app inbox only
([ADR-018](ADR-018-notifications-in-app.md)), refreshed by polling
([ADR-019](ADR-019-inbox-polling-first.md)). The platform owner wants browser push through
Firebase and supplied a Firebase project with a web app and a VAPID key pair. Decisions already
taken by the owner (2026-12-22):

- Provider: **Firebase Cloud Messaging (FCM)**.
- **Messaging only**: no Firebase Analytics (it is not needed for push, sends usage data to Google
  and would require a consent banner).
- The server credential (service account) lives **outside the repository** on developer machines
  and in Key Vault in Azure.

Constraints that shape the design: no transaction open while calling an external service, deny by
default, the person always comes from the session, no secrets in code, logs or `VITE_` variables,
exact dependency versions.

## Decision

### Provider

FCM HTTP v1 through `firebase-admin` in the worker; the Firebase JS SDK (`firebase/app` +
`firebase/messaging`) in the browser. FCM has no per-message cost and needs no Azure resource.

| Alternative                     | Why not now                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------- |
| Web Push with VAPID directly    | No Google dependency, but we would run token/subscription management ourselves; no path to mobile. |
| Azure Notification Hubs         | Billable resource and more infrastructure; revisit if native mobile apps arrive.                   |
| Server-Sent Events / WebSockets | Only reach open tabs; that is ADR-019's concern, not push.                                         |

### What is public and what is secret

| Value                                                                                                       | Nature                    | Where it lives                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web config (`apiKey`, `authDomain`, `projectId`, `messagingSenderId`, `appId`) and the **public** VAPID key | Public identifiers        | Frontend `.env` as `VITE_FIREBASE_*`; `.env.example` holds placeholders only. Restrict the API key to the app's origins in Google Cloud.                                                                                  |
| VAPID **private** key                                                                                       | Secret (kept by Firebase) | Never leaves the Firebase console.                                                                                                                                                                                        |
| Service account JSON (private key)                                                                          | **Secret**                | Local: a file outside the repo, path in `GOOGLE_APPLICATION_CREDENTIALS`. Azure: Key Vault reference; preferred long term: Google Workload Identity Federation with the Container App's managed identity (no key at all). |
| Device registration token                                                                                   | Personal identifier       | Database only; never logged, never returned by the API, never in URLs.                                                                                                                                                    |

### Data model (migration 0008, schema `notifications`)

- `notification_devices`: `id`, `user_id` → `auth.users`, `token` (unique, ≤ 4096), `platform`
  (`WEB` for now), `label` (short browser description derived server-side from the User-Agent),
  `created_at`, `last_seen_at`, `revoked_at`. A token registered by another person moves to that
  person (one device, one owner). Partial index on active devices per user.
- `notification_deliveries`: `id`, `notification_id` → `notifications` (cascade), `device_id` →
  `notification_devices` (cascade), `status` (`PENDING`, `PROCESSING`, `SENT`, `FAILED`,
  `DISCARDED`), `attempts`, `available_at`, `locked_until`, `lock_token`, `last_error_code`,
  `sent_at`, timestamps; unique `(notification_id, device_id)`.

### Flow (no transaction open during the FCM call)

1. The `notifications.in_app` consumer stores the notification and, **in the same transaction**,
   one `PENDING` delivery per active device of each recipient (Strategy: `PUSH` channel). Nothing
   leaves the database yet.
2. A new worker job, **push delivery**, claims pending deliveries with `FOR UPDATE SKIP LOCKED`
   and a lease (same mechanics as ADR-017), commits, then calls FCM **outside** any transaction.
3. A second short transaction records the result, checking the lock token: `SENT`; a retryable
   error schedules a retry with backoff; `UNREGISTERED`/`INVALID_ARGUMENT` revokes the device and
   marks the delivery `DISCARDED`. Error codes only, never provider messages or tokens.
4. Deliveries older than the notification retention are purged with it.

The message is a **data + webpush notification** with the stored plain-text title and body and
the notification id; the service worker shows it and, on click, focuses or opens the app at the
inbox. Title and body travel through Google: they must keep carrying only names the recipient can
already see (ADR-018 rule), never financial data or secrets.

### API (OpenAPI first, permission `notifications.access`, own data only)

| Method & path                                   | Body                         | Response | Notes                                                                         |
| ----------------------------------------------- | ---------------------------- | -------- | ----------------------------------------------------------------------------- |
| `PUT /api/v1/notifications/devices`             | `{ token, platform: 'WEB' }` | `204`    | Registers or refreshes the token for the **session user**. Idempotent.        |
| `POST /api/v1/notifications/devices/unregister` | `{ token }`                  | `204`    | Revokes it if it belongs to the session user; otherwise also `204` (no leak). |

The token goes in the body (never the URL). Logout revokes the current device token too.

### Frontend (`frontAlexia`, feature `notifications`)

- Dependency `firebase` (exact version, `minimumReleaseAge` respected); only `firebase/app` and
  `firebase/messaging` are imported.
- A service worker `firebase-messaging-sw` **bundled by Vite** from source (no `importScripts`
  from a CDN), served from the site root.
- Push is **opt-in**: a control in the bell panel ("Recibir avisos en este navegador"); the browser
  permission prompt appears only after that click, never on page load. Unsupported browsers
  (`isSupported()` false, iOS without an installed web app) show an explanation instead.
- The push feature switches itself off when any `VITE_FIREBASE_*` variable is missing, and in mock
  mode it uses a fake adapter labelled with `DemoDataChip`.
- Foreground messages do not show a system notification; they refresh the unread counter and the
  list (TanStack Query invalidation). Polling stays as the fallback.

### Configuration

- Backend (`src/config`, Zod, `.env.example`): `PUSH_ENABLED` (default `false`),
  `FIREBASE_PROJECT_ID`, `GOOGLE_APPLICATION_CREDENTIALS` (path), `PUSH_BATCH_SIZE`,
  `PUSH_MAX_ATTEMPTS`. The worker refuses to start with `PUSH_ENABLED=true` and no credential;
  the API never needs the credential.
- Frontend: `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`,
  `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID`, `VITE_FIREBASE_VAPID_KEY`.
- CSP / proxy: allow the FCM registration endpoints from the browser.

## Implementation plan (each step stops for approval)

| Step                    | Repository  | Content                                                                                                                                                                                                                               | Done when                                                                                                                           |
| ----------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **3.0 Housekeeping**    | backAlexia  | Pin `firebase-admin` to an exact version (today `^14.7.0`), fix the placeholder in `pnpm-workspace.yaml` (`'@firebase/util': set this to true or false` → an explicit decision, `false` unless its install script is needed).         | `pnpm install --frozen-lockfile` works; checks green.                                                                               |
| **3a. Backend**         | backAlexia  | Contract for the two device endpoints; migration 0008; device repository + routes; `PUSH` delivery creation in the consumer; push-delivery job and `FcmPushProvider` adapter behind a `PushProvider` port; config; logout revocation. | Unit tests with a fake provider; integration tests: claim/lease, retry, invalid token revokes the device, IDOR on device endpoints. |
| **3b. Frontend**        | frontAlexia | Install `firebase`; env variables; service worker; opt-in control; token registration/refresh and unregister on logout; foreground refresh; regenerated OpenAPI types.                                                                | `typecheck`, `lint`, `test`, `build` green; manual check in Chrome and Edge against a local backend with a real token.              |
| **3c. Real send check** | both        | One end-to-end send to a developer's browser with the local credential.                                                                                                                                                               | A role change shows a system notification.                                                                                          |

## Consequences

- No Azure cost; FCM is free. The worker already exists; its CPU/memory use grows with sends.
- Google receives tokens and notification texts; the privacy notice must mention it.
- Browsers can block notifications or drop tokens; the inbox remains the source of truth and
  polling stays.
- Safari on iOS only receives web push for an installed web app; not in scope.
- Decided by the owner (2026-12-22, before 3a): the three notification types of phase 1 go to
  push, with the full title and body (no generic replacement text).
- Step 3a status (2026-12-22): built. Devices: `PUT /api/v1/notifications/devices` and
  `POST /api/v1/notifications/devices/unregister` (token in the body, 204 in both cases).
  Logout needs no extra hook: the job checks the session at send time and discards
  (`SESSION_ENDED`). Push is off unless `PUSH_ENABLED=true` with `FIREBASE_PROJECT_ID` and
  `GOOGLE_APPLICATION_CREDENTIALS` (path to the service account file); only the worker sends.
- Step 3b status (2026-12-22): built in frontAlexia with `firebase` 13.5.1. Own service worker
  (`public/alexia-push-sw.js`, no Firebase code or config in it) shows the data-only message and
  tells open tabs to refresh the inbox. Opt-in switch in the bell panel; the token is registered
  again at every sign-in (binds it to the current session). Logout does not call unregister: the
  backend already drops deliveries of ended sessions. Not yet checked with a real token (step 3c).
- Follow-up: Firebase 13 (web) and firebase-admin 14 deprecate registration tokens in favour of
  Firebase Installation IDs (`register`/`onRegistered`, `send({ fid })`). Tokens still work;
  migrating is a small change on both sides once the FID flow is proven.
