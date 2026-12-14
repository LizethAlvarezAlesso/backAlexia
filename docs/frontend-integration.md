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

## Authentication (Phase 2, ADR-007)

Sign-in is a full-page redirect to `GET /api/v1/auth/login?returnTo=…`; the API completes the
OIDC flow with Entra, stores the session in PostgreSQL and sets the `HttpOnly` session cookie and
the `XSRF-TOKEN` cookie. The frontend reads the session from `GET /api/v1/auth/me` and signs out
with `POST /api/v1/auth/logout`. Tokens never reach the browser, so the frontend's in-memory
access token and client-side refresh are removed in that phase.
