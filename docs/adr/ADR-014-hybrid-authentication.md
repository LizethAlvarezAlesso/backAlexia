# ADR-014: Hybrid authentication (email + password and Microsoft)

- Status: Accepted (2026-12-15). Supersedes [ADR-007](ADR-007-identity-provider-strategy.md).
- Date: 2026-12-15

## Context

This repository is the **template (administrative shell)** every new system starts from. Its
database core (`alexia_postgresql_core.sql`, now the baseline migration) includes local
credentials (`auth.credentials`, Argon2id), lockout, password reset tokens and server-side
sessions (`auth.sessions`). The platform owner asked for sign-in with **email and password and
also with Microsoft**. ADR-007 had chosen Entra ID only, with no local password store.

## Decision

- **Two sign-in methods, one session model.** Both end in the same server-side session in
  `auth.sessions` and the same `HttpOnly` cookie; the rest of the API does not know how the user
  signed in. No JWT reaches the browser.
- **Email + password (implemented):** `POST /api/v1/auth/login`. Argon2id (OWASP parameters,
  automatic rehash when they change), per-account lockout (`LOGIN_MAX_FAILED_ATTEMPTS`,
  `LOGIN_LOCKOUT_MINUTES`), per-IP rate limit, identical answer for unknown user and wrong
  password, minimum length 12 (NIST SP 800-63B), no password in logs, files or arguments.
- **Microsoft (next step):** the API as a confidential OIDC client of Entra ID (authorization
  code + PKCE), behind an `IdentityProvider` port. A new table links `(issuer, subject, tenant)` to
  `auth.users`; users are never linked by email alone. Needs an app registration whose secret or
  certificate lives in Key Vault.
- **Sessions:** a 256-bit random token in the cookie; the database stores only its SHA-256 (in
  `refresh_token_hash`). Idle timeout with sliding expiry and an absolute limit
  (`SESSION_IDLE_TIMEOUT_MINUTES`, `SESSION_ABSOLUTE_TIMEOUT_HOURS`). Revocation is immediate;
  suspended users lose their sessions at the next request.
- **CSRF:** `XSRF-TOKEN` cookie whose value is a digest of the session token; state-changing
  requests must echo it in `X-XSRF-TOKEN`. Login is protected by the JSON content type (preflight)
  and the CORS allow-list.
- **Authorization** keeps reading PostgreSQL on every request with the rules of
  `iam.has_permission` (ADR-004). Permission codes are those of the core schema
  (`admin.users.read`).
- **Bootstrap:** the first user is created with `pnpm user:create --admin` (hidden password
  prompt). It ensures a system `administrator` role with every active permission. The API never
  creates administrators.

## Alternatives

- Entra ID only (ADR-007): no password storage, but external users would need Entra External ID
  (cost per monthly active user) and the template would depend on Azure from day one.
- JWT access + refresh tokens in the browser: rejected for the reasons in ADR-007 (XSS exposure,
  late revocation, stale permissions).

## Consequences

- The platform is now responsible for password storage: Argon2id parameters, lockout, rate
  limits and (pending) password reset and change endpoints must be maintained.
- Pending: password change (honours `must_change_password`), password reset with
  `auth.password_reset_tokens`, the Microsoft provider, and breached-password screening.
