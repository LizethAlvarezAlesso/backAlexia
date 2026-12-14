import { buildApp } from './app.ts';
import { createContainer } from './bootstrap/container.ts';
import { registerGracefulShutdown, runShutdownSteps } from './bootstrap/shutdown.ts';
import { ConfigurationError, loadConfig, type AppConfig } from './config/env.ts';
import { createLogger } from './shared/observability/logger.ts';

/** Process entry point: configuration, wiring, server start and lifecycle. */
async function main(): Promise<void> {
  let config: AppConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    // No logger exists yet; the message lists variable names only, never their values.
    process.stderr.write(
      `${error instanceof ConfigurationError ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }

  const logger = createLogger(config);
  const container = createContainer({ config, logger });
  const app = await buildApp({ config, dependencies: container.dependencies, logger });

  const steps = [
    { name: 'http-server', close: () => app.close() },
    { name: 'container', close: () => container.dispose() },
  ];
  registerGracefulShutdown({ steps, logger, timeoutMs: config.server.shutdownTimeoutMs });

  try {
    await app.listen({ host: config.server.host, port: config.server.port });
  } catch (error) {
    logger.fatal({ err: error }, 'Server failed to start');
    await runShutdownSteps(steps, logger);
    process.exit(1);
  }
}

await main();
