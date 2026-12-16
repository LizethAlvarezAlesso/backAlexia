# ADR-007: Identity provider strategy

- Status: Superseded by [ADR-014](ADR-014-hybrid-authentication.md) (2026-12-15). Previously accepted 2026-12-14.
- Date: 2026-12-14

## Context

The specification prioritises Microsoft Entra ID (OAuth 2.0 / OpenID Connect) and forbids a
custom authentication system without confirmation. The existing frontend implements screens
for email/password login, registration, password reset and email verification, uses HttpOnly
cookies with CSRF protection, and offers Google and Microsoft sign-in. The platform will have
both employees and **external users** (people without a corporate account).

## Decision

- **Backend-for-frontend (BFF) with Microsoft Entra.** The API is a confidential OpenID Connect
  client: it runs the authorization code flow with PKCE, validates the ID token, stores the
  provider tokens server-side and issues an opaque session cookie (`HttpOnly`, `Secure`,
  `SameSite`) to the browser. Tokens never reach the browser.
- State-changing requests require a CSRF token (double-submit `XSRF-TOKEN` cookie →
  `X-XSRF-TOKEN` header, which the frontend already sends).
- Sessions live in PostgreSQL (no Redis requirement): idle and absolute expiry, rotation on
  sign-in, server-side revocation (sign-out, user deactivation, role changes).
- An `IdentityProvider` port supports several issuers. Employees use the workforce tenant;
  external users (email and password, no corporate account) use a **Microsoft Entra External ID
  external tenant**, which stores and verifies their passwords. The sign-in UI is decided in
  D16. Users are linked by `(issuer, subject)` and tenant id, never by email alone.
- The API also accepts bearer tokens, validated with `jose` (signature against a cached, rotating
  JWKS, allowed algorithms, issuer, audience, expiry, not-before), **only for service-to-service
  callers** (AI services, integrations), never from the browser.
- The confidential client credential (preferably a certificate) is kept in Key Vault.
- No local password store: password policies, MFA, resets and lockout are handled by Entra.

## Alternatives

- (a) SPA + MSAL + bearer tokens: stateless API, but tokens live in the browser and the frontend
  auth layer must be rebuilt. Rejected.
- (c) Own credential store: password storage, MFA, resets, lockout and breach monitoring
  would become our responsibility. Rejected.
- Azure AD B2C: no longer offered to new customers; Entra External ID is its successor.

## Consequences

- The API holds session state (PostgreSQL table); it stays horizontally scalable because no
  session lives in process memory.
- The frontend's register, forgot/reset password and email verification screens become
  obsolete; sign-in becomes a redirect to `GET /api/v1/auth/login` (provider chosen by the API).
- The frontend and the API must share a site (for example `app.<domain>` and `api.<domain>`,
  or one origin through Front Door) so browsers do not block the cookie as third-party.
- The API can call Power BI / Fabric on behalf of the user (On-Behalf-Of) if decision D6
  requires user-delegated access.
