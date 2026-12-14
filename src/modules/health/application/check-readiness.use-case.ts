import { withTimeout } from '../../../shared/resilience/with-timeout.ts';
import type { HealthCheck } from './ports/health-check.ts';

export type DependencyStatus = 'up' | 'down';

export interface DependencyReport {
  readonly name: string;
  readonly status: DependencyStatus;
  readonly durationMs: number;
}

export interface ReadinessReport {
  readonly ready: boolean;
  readonly checks: readonly DependencyReport[];
}

export interface CheckReadinessDependencies {
  readonly checks: readonly HealthCheck[];
  readonly timeoutMs: number;
  /** Receives the real failure, which is logged but never returned to the caller. */
  readonly onCheckFailed: (name: string, error: unknown) => void;
  readonly now?: () => number;
}

export type CheckReadiness = () => Promise<ReadinessReport>;

/** Runs every critical check in parallel, each bounded by its own timeout. */
export function createCheckReadiness(deps: CheckReadinessDependencies): CheckReadiness {
  const now = deps.now ?? (() => performance.now());

  async function run(check: HealthCheck): Promise<DependencyReport> {
    const startedAt = now();
    try {
      await withTimeout(
        (signal) => check.check(signal),
        deps.timeoutMs,
        () => new Error(`Health check "${check.name}" timed out after ${deps.timeoutMs} ms`),
      );
      return { name: check.name, status: 'up', durationMs: Math.round(now() - startedAt) };
    } catch (error) {
      deps.onCheckFailed(check.name, error);
      return { name: check.name, status: 'down', durationMs: Math.round(now() - startedAt) };
    }
  }

  return async () => {
    const checks = await Promise.all(deps.checks.map(run));
    return { ready: checks.every((check) => check.status === 'up'), checks };
  };
}
