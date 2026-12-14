import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { CheckReadiness } from '../application/check-readiness.use-case.ts';
import { livenessRouteSchema, readinessRouteSchema } from './health.schemas.ts';

export interface HealthPluginOptions {
  readonly checkReadiness: CheckReadiness;
}

/**
 * Probe endpoints for Azure Container Apps / Docker. They are unauthenticated, excluded from
 * rate limiting and return no internal detail.
 */
export const healthPlugin: FastifyPluginAsyncTypebox<HealthPluginOptions> = async (
  app,
  options,
) => {
  // Probes run every few seconds: keep them out of rate limiting and out of the info-level logs.
  const probe = { config: { rateLimit: false }, logLevel: 'warn' } as const;

  app.get('/live', { ...probe, schema: livenessRouteSchema }, async () => ({
    status: 'ok' as const,
  }));

  app.get('/ready', { ...probe, schema: readinessRouteSchema }, async (_request, reply) => {
    const report = await options.checkReadiness();
    return reply.code(report.ready ? 200 : 503).send({
      status: report.ready ? 'ready' : 'not_ready',
      checks: report.checks.map((check) => ({
        name: check.name,
        status: check.status,
        duration_ms: check.durationMs,
      })),
    });
  });
};
