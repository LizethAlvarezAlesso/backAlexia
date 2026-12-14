import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import fp from 'fastify-plugin';
import type { FastifyPluginAsync } from 'fastify';
import type { AppConfig } from '../config/env.ts';

export interface SwaggerPluginOptions {
  readonly config: AppConfig;
}

export const API_DOCS_PREFIX = '/docs';

/**
 * OpenAPI document generated from the route schemas (the public contract of the API).
 * Must be registered before the routes it documents. The UI and the JSON document are only
 * served when API_DOCS_ENABLED is true (off by default in staging/production).
 */
const swaggerDocs: FastifyPluginAsync<SwaggerPluginOptions> = async (app, { config }) => {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: config.app.name,
        version: config.app.version,
        description: 'Enterprise platform API. Errors follow RFC 9457 (application/problem+json).',
      },
      tags: [{ name: 'health', description: 'Liveness and readiness probes' }],
    },
  });

  if (config.api.docsEnabled) {
    await app.register(swaggerUi, {
      routePrefix: API_DOCS_PREFIX,
      staticCSP: true,
      uiConfig: { docExpansion: 'list', deepLinking: false },
    });
  }
};

export const swaggerPlugin = fp(swaggerDocs, { name: 'swagger' });
