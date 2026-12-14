import { fileURLToPath } from 'node:url';
import { ConfigurationError, loadConfig } from './config/env.ts';
import { runMigrations } from './shared/database/migrator.ts';
import { createLogger } from './shared/observability/logger.ts';

/**
 * Migration entry point (`node dist/migrate.js`, or `pnpm db:migrate` in development).
 * The migrations folder sits next to src/ and dist/, so the same relative path works for both.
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
  try {
    await runMigrations({
      config: config.database,
      migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
      logger,
    });
  } catch (error) {
    logger.fatal({ err: error }, 'Migration failed');
    process.exitCode = 1;
  }
}

await main();
