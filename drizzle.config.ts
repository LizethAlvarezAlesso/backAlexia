import { defineConfig } from 'drizzle-kit';

/**
 * Drizzle Kit is a development tool: it generates versioned SQL migrations from the
 * persistence schemas of each module. Migrations are applied by `src/migrate.ts`, never with
 * `drizzle-kit push` (forbidden outside throw-away local databases).
 *
 * `generate` works offline and needs at least one schema file (the first arrives in Phase 2).
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/modules/*/infrastructure/persistence/schemas/*.ts',
  out: './drizzle',
  casing: 'snake_case',
  strict: true,
  verbose: true,
  migrations: { table: '__drizzle_migrations', schema: 'drizzle' },
  dbCredentials: { url: process.env['DATABASE_URL'] ?? '' },
});
