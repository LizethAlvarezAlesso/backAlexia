import { describe, expect, it, vi } from 'vitest';
import { createCheckReadiness, type HealthCheck } from '../../../../src/modules/health/index.ts';

const up = (name: string): HealthCheck => ({ name, check: () => Promise.resolve() });
const down = (name: string, error: Error): HealthCheck => ({
  name,
  check: () => Promise.reject(error),
});

describe('createCheckReadiness', () => {
  it('is ready when every check passes', async () => {
    const checkReadiness = createCheckReadiness({
      checks: [up('postgres'), up('other')],
      timeoutMs: 100,
      onCheckFailed: vi.fn(),
    });

    const report = await checkReadiness();
    expect(report.ready).toBe(true);
    expect(report.checks.map((check) => check.status)).toEqual(['up', 'up']);
  });

  it('is not ready when one check fails, and reports the cause only to the callback', async () => {
    const failure = new Error('connect ECONNREFUSED 10.0.0.4:5432');
    const onCheckFailed = vi.fn();
    const checkReadiness = createCheckReadiness({
      checks: [up('cache'), down('postgres', failure)],
      timeoutMs: 100,
      onCheckFailed,
    });

    const report = await checkReadiness();

    expect(report.ready).toBe(false);
    expect(report.checks).toEqual([
      expect.objectContaining({ name: 'cache', status: 'up' }),
      expect.objectContaining({ name: 'postgres', status: 'down' }),
    ]);
    expect(JSON.stringify(report)).not.toContain('ECONNREFUSED');
    expect(onCheckFailed).toHaveBeenCalledWith('postgres', failure);
  });

  it('marks a check that does not answer in time as down and aborts it', async () => {
    let receivedSignal: AbortSignal | undefined;
    const hanging: HealthCheck = {
      name: 'postgres',
      check: (signal) => {
        receivedSignal = signal;
        return new Promise(() => undefined);
      },
    };
    const onCheckFailed = vi.fn();
    const checkReadiness = createCheckReadiness({
      checks: [hanging],
      timeoutMs: 20,
      onCheckFailed,
    });

    const report = await checkReadiness();

    expect(report.ready).toBe(false);
    expect(receivedSignal?.aborted).toBe(true);
    expect(onCheckFailed).toHaveBeenCalledWith('postgres', expect.any(Error));
  });

  it('measures each check with the injected clock', async () => {
    let time = 100;
    const checkReadiness = createCheckReadiness({
      checks: [{ name: 'postgres', check: () => ((time += 7), Promise.resolve()) }],
      timeoutMs: 100,
      onCheckFailed: vi.fn(),
      now: () => time,
    });

    const report = await checkReadiness();
    expect(report.checks[0]?.durationMs).toBe(7);
  });
});
