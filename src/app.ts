import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type RawReplyDefaultExpression,
  type RawRequestDefaultExpression,
  type RawServerDefault,
} from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { AppDependencies } from './bootstrap/container.ts';
import { registerModules } from './bootstrap/register-modules.ts';
import type { AppConfig } from './config/env.ts';
import { errorHandlerPlugin } from './plugins/error-handler.plugin.ts';
import { observabilityPlugin } from './plugins/observability.plugin.ts';
import { securityPlugin } from './plugins/security.plugin.ts';
import { swaggerPlugin } from './plugins/swagger.plugin.ts';
import { REQUEST_ID_HEADER, resolveRequestId } from './shared/observability/request-context.ts';

export type App = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  FastifyBaseLogger,
  TypeBoxTypeProvider
>;

export interface AppOptions {
  readonly config: AppConfig;
  readonly dependencies: AppDependencies;
  /** Shared pino instance. Omit to build a silent app (tests). */
  readonly logger?: FastifyBaseLogger;
}

/** A hop count trusts the N closest proxies (same semantics as proxy-addr's numeric form). */
function toTrustProxy(
  setting: boolean | number,
): boolean | ((address: string, hop: number) => boolean) {
  if (typeof setting === 'boolean') return setting;
  return (_address, hop) => hop < setting;
}

/**
 * Builds the HTTP application without listening on a port, so tests can drive it with
 * `app.inject()`. Starting the server and the process lifecycle belong to main.ts.
 *
 * Registration order matters: cross-cutting plugins first (they use fastify-plugin to apply to
 * the whole tree), then the OpenAPI generator, then the feature modules.
 */
export async function buildApp(options: AppOptions): Promise<App> {
  const { config, dependencies } = options;

  const app = Fastify({
    ...(options.logger === undefined ? { logger: false } : { loggerInstance: options.logger }),
    // Fastify's per-request logs are replaced by the single structured access log line of the
    // observability plugin; the request id is logged as `request_id`.
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'request_id',
    }),
    requestIdHeader: false,
    genReqId: (request) => resolveRequestId(request.headers[REQUEST_ID_HEADER]),
    trustProxy: toTrustProxy(config.server.trustProxy),
    bodyLimit: config.server.bodyLimitBytes,
    ajv: {
      customOptions: {
        // Strict input validation: unknown properties are rejected (with
        // `additionalProperties: false` in the schema) instead of being silently stripped.
        removeAdditional: false,
      },
    },
  }).withTypeProvider<TypeBoxTypeProvider>();

  await app.register(observabilityPlugin);
  await app.register(errorHandlerPlugin);
  await app.register(securityPlugin, { security: config.security });
  await app.register(swaggerPlugin, { config });

  await registerModules(app, { config, dependencies });

  return app;
}
