import closeWithGrace from 'close-with-grace';
import type { Logger } from 'pino';

export interface ShutdownStep {
  readonly name: string;
  close(): Promise<void>;
}

/**
 * Closes resources in the given order. Each step runs even if a previous one failed, so a
 * broken HTTP server never prevents the database pool from being released.
 * Returns false if any step failed.
 */
export async function runShutdownSteps(
  steps: readonly ShutdownStep[],
  logger: Pick<Logger, 'info' | 'error'>,
): Promise<boolean> {
  let succeeded = true;
  for (const step of steps) {
    try {
      await step.close();
      logger.info({ component: step.name }, 'Closed');
    } catch (error) {
      succeeded = false;
      logger.error({ err: error, component: step.name }, 'Failed to close');
    }
  }
  return succeeded;
}

/**
 * Wires SIGTERM/SIGINT (and uncaught errors) to an orderly shutdown:
 *   1. stop accepting connections and drain in-flight requests (Fastify answers 503 meanwhile);
 *   2. release pools and clients.
 * If it takes longer than `timeoutMs`, the process exits with code 1. Keep `timeoutMs` below
 * the platform's termination grace period (Azure Container Apps: 30 s by default).
 */
export function registerGracefulShutdown(options: {
  readonly steps: readonly ShutdownStep[];
  readonly logger: Logger;
  readonly timeoutMs: number;
}): void {
  const { steps, logger, timeoutMs } = options;

  closeWithGrace(
    {
      delay: timeoutMs,
      logger: {
        error: (message: unknown) => {
          logger.error({ detail: message }, 'Shutdown error');
        },
      },
      onTimeout: (delay) => {
        logger.fatal({ delay_ms: delay }, 'Graceful shutdown timed out');
      },
    },
    async ({ signal, err }) => {
      if (err === undefined) {
        logger.info({ signal }, 'Shutting down');
      } else {
        logger.fatal({ err }, 'Unhandled error; shutting down');
      }
      const succeeded = await runShutdownSteps(steps, logger);
      if (err !== undefined || !succeeded) process.exitCode = 1;
    },
  );
}
