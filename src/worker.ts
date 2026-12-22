import { createWorkerContainer } from './bootstrap/worker-container.ts';
import { registerGracefulShutdown } from './bootstrap/shutdown.ts';
import { ConfigurationError, loadConfig, type AppConfig } from './config/env.ts';
import { pushConfigIssues } from './config/push.ts';
import { workerConfigIssues } from './config/worker.ts';
import { createLogger } from './shared/observability/logger.ts';

/**
 * Worker entry point (ADR-017): processes platform events and push deliveries (ADR-020) (`node dist/worker.js`, or
 * `pnpm dev:worker` in development). Same image and configuration as the API, no HTTP listener.
 */
async function main(): Promise<void> {
  let config: AppConfig;
  try {
    config = loadConfig(process.env);
    const issues = [...workerConfigIssues(config), ...pushConfigIssues(config.push)];
    if (issues.length > 0) throw new ConfigurationError(issues);
  } catch (error) {
    // No logger exists yet; the message lists variable names only, never their values.
    process.stderr.write(
      `${error instanceof ConfigurationError ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }

  const logger = createLogger(config).child({ component: 'worker' });
  const container = createWorkerContainer({ config, logger });

  registerGracefulShutdown({
    steps: [
      // Stop claiming and let in-flight claims finish before the pool closes.
      { name: 'event-worker', close: () => container.worker.stop() },
      { name: 'container', close: () => container.dispose() },
    ],
    logger,
    timeoutMs: config.server.shutdownTimeoutMs,
  });

  logger.info(
    {
      consumers: container.consumerCodes,
      push_enabled: container.pushEnabled,
      batch_size: config.worker.batchSize,
      concurrency: config.worker.concurrency,
      lease_ms: config.worker.leaseMs,
      poll_interval_ms: config.worker.pollIntervalMs,
    },
    'Worker started',
  );
  await container.worker.start();
  logger.info('Worker stopped');
}

await main();
