import fp from 'fastify-plugin';
import type { FastifyPluginAsync } from 'fastify';
import {
  CORRELATION_ID_HEADER,
  REQUEST_ID_HEADER,
  resolveCorrelationId,
} from '../shared/observability/request-context.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** Correlation id of the business flow this request belongs to. */
    correlationId: string;
  }
}

/**
 * Request tracing basics:
 *  - echoes X-Request-ID / X-Correlation-ID on every response (errors included);
 *  - binds `correlation_id` to the request logger (`request_id` is bound by Fastify);
 *  - writes one structured access log line per request, using the route template
 *    (`/api/v1/users/:id`) instead of the raw URL so ids and query strings never reach the logs.
 *
 * Fastify's own request logging is disabled in app.ts in favour of this line.
 */
const observability: FastifyPluginAsync = async (app) => {
  app.decorateRequest('correlationId', '');

  app.addHook('onRequest', async (request, reply) => {
    request.correlationId = resolveCorrelationId(
      request.headers[CORRELATION_ID_HEADER],
      request.id,
    );
    request.log = request.log.child({ correlation_id: request.correlationId });
    reply.header(REQUEST_ID_HEADER, request.id);
    reply.header(CORRELATION_ID_HEADER, request.correlationId);
  });

  app.addHook('onResponse', async (request, reply) => {
    request.log.info(
      {
        http_method: request.method,
        endpoint: request.routeOptions.url ?? 'unmatched',
        http_status: reply.statusCode,
        duration_ms: Math.round(reply.elapsedTime),
      },
      'request completed',
    );
  });
};

export const observabilityPlugin = fp(observability, { name: 'observability' });
