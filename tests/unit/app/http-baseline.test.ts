import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.ts';
import { buildTestApp } from '../../helpers/build-test-app.ts';

let app: App | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('request tracing', () => {
  it('generates a request id and uses it as correlation id by default', async () => {
    app = await buildTestApp();
    const response = await app.inject({ method: 'GET', url: '/health/live' });

    const requestId = response.headers['x-request-id'];
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.headers['x-correlation-id']).toBe(requestId);
  });

  it('propagates valid incoming ids', async () => {
    app = await buildTestApp();
    const response = await app.inject({
      method: 'GET',
      url: '/health/live',
      headers: { 'x-request-id': 'edge-123', 'x-correlation-id': 'flow-abc' },
    });
    expect(response.headers['x-request-id']).toBe('edge-123');
    expect(response.headers['x-correlation-id']).toBe('flow-abc');
  });

  it('replaces ids that could inject content into logs or headers', async () => {
    app = await buildTestApp();
    const response = await app.inject({
      method: 'GET',
      url: '/health/live',
      headers: { 'x-request-id': 'a b\tc', 'x-correlation-id': 'x'.repeat(500) },
    });
    expect(response.headers['x-request-id']).not.toBe('a b\tc');
    expect(response.headers['x-correlation-id']).toBe(response.headers['x-request-id']);
  });
});

describe('security headers', () => {
  it('sends hardened headers on every response', async () => {
    app = await buildTestApp();
    const response = await app.inject({ method: 'GET', url: '/health/live' });

    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['strict-transport-security']).toContain('max-age=');
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    expect(response.headers['x-powered-by']).toBeUndefined();
  });
});

describe('CORS', () => {
  const env = { CORS_ALLOWED_ORIGINS: 'https://app.example.com' };

  it('allows configured origins with credentials', async () => {
    app = await buildTestApp({ env });
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/health/live',
      headers: { origin: 'https://app.example.com', 'access-control-request-method': 'GET' },
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  it('never reflects other origins', async () => {
    app = await buildTestApp({ env });
    const response = await app.inject({
      method: 'GET',
      url: '/health/live',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('is closed when no origin is configured', async () => {
    app = await buildTestApp();
    const response = await app.inject({
      method: 'GET',
      url: '/health/live',
      headers: { origin: 'https://app.example.com' },
    });
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('rate limiting', () => {
  const env = { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '60000' };

  it('answers 429 Problem Details with Retry-After once the limit is exceeded', async () => {
    app = await buildTestApp({ env });
    const call = () => app!.inject({ method: 'GET', url: '/docs/json' });

    expect((await call()).statusCode).toBe(200);
    expect((await call()).statusCode).toBe(200);
    const limited = await call();

    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    expect(limited.headers['content-type']).toContain('application/problem+json');
    expect(limited.json()).toMatchObject({ code: 'RATE_LIMIT_EXCEEDED', status: 429 });
  });

  it('never limits health probes', async () => {
    app = await buildTestApp({ env });
    for (let i = 0; i < 5; i += 1) {
      const response = await app.inject({ method: 'GET', url: '/health/live' });
      expect(response.statusCode).toBe(200);
    }
  });

  it('can be disabled', async () => {
    app = await buildTestApp({ env: { ...env, RATE_LIMIT_ENABLED: 'false' } });
    for (let i = 0; i < 4; i += 1) {
      expect((await app.inject({ method: 'GET', url: '/docs/json' })).statusCode).toBe(200);
    }
  });
});

describe('API documentation', () => {
  it('serves the OpenAPI document when enabled', async () => {
    app = await buildTestApp({ env: { API_DOCS_ENABLED: 'true' } });
    const response = await app.inject({ method: 'GET', url: '/docs/json' });

    expect(response.statusCode).toBe(200);
    const document = response.json<{ openapi: string; paths: Record<string, unknown> }>();
    expect(document.openapi).toBe('3.1.0');
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining(['/health/live', '/health/ready']),
    );
  });

  it('is not exposed when disabled', async () => {
    app = await buildTestApp({ env: { API_DOCS_ENABLED: 'false' } });
    const response = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(response.statusCode).toBe(404);
  });
});
