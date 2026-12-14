import { buildApp, type App } from '../../src/app.ts';
import type { AppDependencies } from '../../src/bootstrap/container.ts';
import type { ReadinessReport } from '../../src/modules/health/index.ts';
import { buildTestConfig } from './test-config.ts';

export const READY: ReadinessReport = {
  ready: true,
  checks: [{ name: 'postgres', status: 'up', durationMs: 1 }],
};

export interface TestAppOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly dependencies?: Partial<AppDependencies>;
  /** Extra routes registered after the app is built, e.g. to trigger specific errors. */
  readonly extend?: (app: App) => void;
}

/** Builds the real application with fake dependencies. Remember to `await app.close()`. */
export async function buildTestApp(options: TestAppOptions = {}): Promise<App> {
  const app = await buildApp({
    config: buildTestConfig(options.env),
    dependencies: {
      checkReadiness: () => Promise.resolve(READY),
      ...options.dependencies,
    },
  });
  options.extend?.(app);
  await app.ready();
  return app;
}
