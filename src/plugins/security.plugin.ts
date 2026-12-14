import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fp from 'fastify-plugin';
import type { FastifyPluginAsync } from 'fastify';
import type { SecurityConfig } from '../config/security.ts';
import {
  CORRELATION_ID_HEADER,
  REQUEST_ID_HEADER,
} from '../shared/observability/request-context.ts';

export interface SecurityPluginOptions {
  readonly security: SecurityConfig;
}

/**
 * Baseline HTTP protections applied to every route:
 *  - security headers (helmet);
 *  - CORS restricted to an explicit allow-list (no wildcard; disabled when the list is empty);
 *  - per-client rate limiting.
 *
 * The rate-limit store is in memory, so limits apply per replica. A shared Redis store is a
 * Phase 5 decision. Behind a reverse proxy, TRUST_PROXY must be set for client IPs to be right.
 */
const security: FastifyPluginAsync<SecurityPluginOptions> = async (app, { security: config }) => {
  await app.register(helmet, { global: true });

  const { allowedOrigins, allowCredentials } = config.cors;
  await app.register(cors, {
    origin: allowedOrigins.length > 0 ? [...allowedOrigins] : false,
    credentials: allowCredentials,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: [
      'authorization',
      'content-type',
      'idempotency-key',
      'x-xsrf-token',
      REQUEST_ID_HEADER,
      CORRELATION_ID_HEADER,
    ],
    exposedHeaders: [REQUEST_ID_HEADER, CORRELATION_ID_HEADER, 'retry-after'],
    maxAge: 600,
  });

  if (config.rateLimit.enabled) {
    await app.register(rateLimit, {
      global: true,
      max: config.rateLimit.max,
      timeWindow: config.rateLimit.windowMs,
      // The thrown value reaches the central error handler, which renders Problem Details.
      errorResponseBuilder: (_request, context) => ({
        statusCode: 429,
        message: `Too many requests. Retry in ${context.after}.`,
      }),
    });
  }
};

export const securityPlugin = fp(security, { name: 'security' });
