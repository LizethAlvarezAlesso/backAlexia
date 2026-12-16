import { fileURLToPath } from 'node:url';
import { ConfigurationError, loadConfig } from './config/env.ts';
import { registerBaseline, runMigrations } from './shared/database/migrator.ts';
import { createLogger } from './shared/observability/logger.ts';

/** A table created by the baseline migration; its presence proves the baseline was applied. */
const BASELINE_MARKER_TABLE = 'auth.users';

/**
 * Migration entry point (`node dist/migrate.js`, or `pnpm db:migrate` in development).
 * The migrations folder sits next to src/ and dist/, so the same relative path works for both.
 *
 * `--baseline` (`pnpm db:baseline`) registers the baseline as applied, for a database created
 * beforehand from alexia_postgresql_core.sql; later migrations still need `pnpm db:migrate`.
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    process.stderr.write(
      `${error instanceof ConfigurationError ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }

  const logger = createLogger(config).child({ component: 'migrations' });
  const options = {
    config: config.database,
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
    logger,
  };
  try {
    if (process.argv.includes('--baseline')) {
      await registerBaseline({ ...options, markerTable: BASELINE_MARKER_TABLE });
    } else {
      await runMigrations(options);
    }
  } catch (error) {
    logger.fatal({ err: error }, 'Migration failed');
    process.exitCode = 1;
  }
}

await main();
