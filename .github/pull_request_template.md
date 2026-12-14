## What and why

<!-- One or two sentences. Link the ticket: PLAT-000 -->

## How it was verified

- [ ] `pnpm verify` (lint, format, types, unit tests with coverage, build)
- [ ] `pnpm test:integration` when persistence or wiring changed
- [ ] New or changed endpoints have TypeBox schemas for params, query, body **and** responses

## Architecture and security checklist

- [ ] Dependencies point inwards (domain ← application ← infrastructure / presentation); ESLint passes
- [ ] No business logic in routes, handlers, hooks or plugins
- [ ] Protected operations check the permission **and** access to the specific resource (no IDOR/BOLA)
- [ ] No secrets, tokens or personal data in code, fixtures or logs
- [ ] Migrations are generated with `pnpm db:generate`, reviewed, and backwards compatible with the running version
- [ ] Docs/ADRs updated if a decision changed

## Risks and rollback

<!-- What could break, and how to undo it. -->
