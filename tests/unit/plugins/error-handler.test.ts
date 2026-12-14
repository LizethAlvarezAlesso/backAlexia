import { Type } from 'typebox';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../../../src/app.ts';
import {
  AuthenticationError,
  AuthorizationError,
  ConflictError,
  DomainError,
  InfrastructureError,
  ProviderTimeoutError,
  ProviderUnavailableError,
  ResourceNotFoundError,
  ValidationError,
  ExternalProviderError,
  type AppError,
} from '../../../src/shared/errors/index.ts';
import { buildTestApp } from '../../helpers/build-test-app.ts';

const thrown: Record<string, () => AppError | Error> = {
  domain: () => new DomainError('BUDGET_CLOSED', 'The budget period is closed.'),
  validation: () =>
    new ValidationError('Dates are inconsistent.', [
      { field: 'body/endDate', message: 'must be after startDate' },
    ]),
  authentication: () => new AuthenticationError(),
  authorization: () => new AuthorizationError('RESOURCE_ACCESS_DENIED'),
  notFound: () => new ResourceNotFoundError(),
  conflict: () => new ConflictError('USER_ALREADY_EXISTS', 'A user with that identity exists.'),
  provider: () => new ExternalProviderError('powerbi', 'PROVIDER_ERROR', 'Upstream said: secret'),
  providerTimeout: () => new ProviderTimeoutError('fabric'),
  providerUnavailable: () => new ProviderUnavailableError('ai-service'),
  infrastructure: () =>
    new InfrastructureError('DB_FAILURE', 'SELECT * FROM users failed on db-prod-01'),
  unexpected: () => new Error('TypeError at internal/secret/path.ts:42'),
};

let app: App;

beforeAll(async () => {
  app = await buildTestApp({
    extend: (instance) => {
      instance.get<{ Params: { kind: string } }>('/test/throw/:kind', (request) => {
        const factory = thrown[request.params.kind];
        if (factory === undefined) throw new Error('unknown kind');
        throw factory();
      });
      instance.post(
        '/test/validate',
        {
          schema: {
            body: Type.Object(
              { name: Type.String({ minLength: 2 }), age: Type.Integer({ minimum: 0 }) },
              { additionalProperties: false },
            ),
          },
        },
        (request) => request.body,
      );
    },
  });
});

afterAll(async () => {
  await app.close();
});

describe('error handler (RFC 9457)', () => {
  it.each([
    ['domain', 422, 'BUDGET_CLOSED', 'The budget period is closed.'],
    ['authentication', 401, 'AUTHENTICATION_REQUIRED', 'Authentication is required.'],
    ['authorization', 403, 'RESOURCE_ACCESS_DENIED', 'You do not have access to this resource.'],
    ['notFound', 404, 'RESOURCE_NOT_FOUND', 'The requested resource was not found.'],
    ['conflict', 409, 'USER_ALREADY_EXISTS', 'A user with that identity exists.'],
    ['provider', 502, 'PROVIDER_ERROR', 'Bad Gateway'],
    ['providerUnavailable', 503, 'PROVIDER_UNAVAILABLE', 'Service Unavailable'],
    ['providerTimeout', 504, 'PROVIDER_TIMEOUT', 'Gateway Timeout'],
  ])('maps %s errors to %i with code %s', async (kind, status, code, detail) => {
    const response = await app.inject({ method: 'GET', url: `/test/throw/${kind}` });

    expect(response.statusCode).toBe(status);
    expect(response.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(response.json()).toEqual({
      type: `urn:problem:${code.toLowerCase().replaceAll('_', '-')}`,
      title: expect.any(String) as string,
      status,
      detail,
      instance: `/test/throw/${kind}`,
      code,
      requestId: response.headers['x-request-id'],
    });
  });

  it('includes field violations of application validation errors', async () => {
    const response = await app.inject({ method: 'GET', url: '/test/throw/validation' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [{ field: 'body/endDate', message: 'must be after startDate' }],
    });
  });

  it.each(['infrastructure', 'unexpected'])('hides internal details of %s errors', async (kind) => {
    const response = await app.inject({ method: 'GET', url: `/test/throw/${kind}` });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toMatch(/SELECT|db-prod|secret|internal\/|stack/i);
    expect(response.json()).toMatchObject({ status: 500, title: 'Internal Server Error' });
  });

  it('reports schema violations per field', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/test/validate',
      payload: { name: 'A' },
    });

    expect(response.statusCode).toBe(400);
    const body = response.json<{ code: string; errors: { field: string }[] }>();
    expect(body.code).toBe('REQUEST_VALIDATION_FAILED');
    expect(body.errors.length).toBeGreaterThan(0);
    expect(body.errors[0]?.field).toMatch(/^body\//);
  });

  it('rejects unknown properties instead of silently dropping them', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/test/validate',
      payload: { name: 'Ana', age: 30, isAdmin: true },
    });
    expect(response.statusCode).toBe(400);
  });

  it('accepts a valid body', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/test/validate',
      payload: { name: 'Ana', age: 30 },
    });
    expect(response.statusCode).toBe(200);
  });

  it('turns malformed JSON into a 400 problem', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/test/validate',
      headers: { 'content-type': 'application/json' },
      payload: '{"name": ',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'BAD_REQUEST', status: 400 });
  });

  it('turns unsupported media types into a 415 problem', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/test/validate',
      headers: { 'content-type': 'application/xml' },
      payload: '<a/>',
    });
    expect(response.statusCode).toBe(415);
    expect(response.json()).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' });
  });

  it('answers unknown routes with a 404 problem that does not echo the query string', async () => {
    const response = await app.inject({ method: 'GET', url: '/missing?access_token=abc123' });

    expect(response.statusCode).toBe(404);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({ code: 'ROUTE_NOT_FOUND', instance: '/missing' });
    expect(response.body).not.toContain('abc123');
  });
});
