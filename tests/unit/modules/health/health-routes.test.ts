import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../../src/app.ts';
import { buildTestApp } from '../../../helpers/build-test-app.ts';

let app: App | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('GET /health/live', () => {
  it('does not depend on any dependency', async () => {
    const checkReadiness = vi.fn();
    app = await buildTestApp({ dependencies: { checkReadiness } });

    const response = await app.inject({ method: 'GET', url: '/health/live' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(checkReadiness).not.toHaveBeenCalled();
  });
});

describe('GET /health/ready', () => {
  it('answers 200 when the instance can serve traffic', async () => {
    app = await buildTestApp();
    const response = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: 'ready',
      checks: [{ name: 'postgres', status: 'up', duration_ms: 1 }],
    });
  });

  it('answers 503 when a critical dependency is down', async () => {
    app = await buildTestApp({
      dependencies: {
        checkReadiness: () =>
          Promise.resolve({
            ready: false,
            checks: [{ name: 'postgres', status: 'down', durationMs: 3000 }],
          }),
      },
    });
    const response = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      status: 'not_ready',
      checks: [{ name: 'postgres', status: 'down', duration_ms: 3000 }],
    });
  });

  it('fails closed with a 500 problem if the readiness check itself throws', async () => {
    app = await buildTestApp({
      dependencies: { checkReadiness: () => Promise.reject(new Error('boom')) },
    });
    const response = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('boom');
  });
});
