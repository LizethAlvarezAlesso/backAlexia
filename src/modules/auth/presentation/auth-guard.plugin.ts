import fp from 'fastify-plugin';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { AuthConfig } from '../../../config/auth.ts';
import { AppError, AuthenticationError, AuthorizationError } from '../../../shared/errors/index.ts';
import type { AccessDenialRecorder } from '../application/ports/auth-ports.ts';
import type { AuthenticateSession, Principal } from '../application/session.use-cases.ts';
import { CSRF_HEADER_NAME, isValidCsrfToken } from './session-cookies.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Opt-out of the session guard. Only for endpoints that must work signed out (login). */
    public?: boolean;
    /** Usable while the session still has to replace a temporary password. */
    allowsPendingPasswordChange?: boolean;
  }
  interface FastifyRequest {
    /** Set by the auth guard on every non-public route; null only on public routes. */
    principal: Principal | null;
  }
}

export interface AuthGuardOptions {
  readonly authenticateSession: AuthenticateSession;
  readonly session: AuthConfig['session'];
  readonly accessDenials: AccessDenialRecorder;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The principal of a guarded route. Throws if used on a public route by mistake. */
export function requirePrincipal(request: FastifyRequest): Principal {
  if (request.principal === null) throw new AuthenticationError();
  return request.principal;
}

/**
 * Deny by default: every route registered in the same scope after this plugin requires a valid
 * session cookie, unless it declares `config: { public: true }`. State-changing requests also
 * need the session-bound CSRF token in X-XSRF-TOKEN. Fails closed: if the session store cannot be
 * read, the error propagates and the request is rejected.
 */
const authGuard: FastifyPluginAsync<AuthGuardOptions> = async (app, options) => {
  app.decorateRequest('principal', null);

  app.addHook('onRequest', async (request) => {
    if (request.routeOptions.config.public === true) return;

    const token = request.cookies[options.session.cookieName];
    if (token === undefined || token === '') throw new AuthenticationError();

    const principal = await options.authenticateSession(token);
    if (principal === null) {
      throw new AuthenticationError('SESSION_EXPIRED', 'The session has expired or was closed.');
    }

    if (
      !SAFE_METHODS.has(request.method) &&
      !isValidCsrfToken(token, request.headers[CSRF_HEADER_NAME])
    ) {
      throw new AuthorizationError('CSRF_TOKEN_INVALID', 'The CSRF token is missing or invalid.');
    }
    if (
      principal.mustChangePassword &&
      request.routeOptions.config.allowsPendingPasswordChange !== true
    ) {
      throw new AuthorizationError(
        'PASSWORD_CHANGE_REQUIRED',
        'Set a new password before using the platform.',
      );
    }
    request.principal = principal;
  });

  // Evidence of denied attempts by authenticated people. onError runs after the route failed,
  // so the operation's transaction has already rolled back; the record is a separate statement.
  // A failure to record is logged and never changes the answer (still 403).
  app.addHook('onError', async (request, _reply, error) => {
    if (request.principal === null || !(error instanceof AppError)) return;
    if (error.kind !== 'authorization') return;
    try {
      await options.accessDenials.record({
        userId: request.principal.userId,
        code: error.code,
        method: request.method,
        route: request.routeOptions.url ?? 'unknown',
        ipAddress: request.ip === '' ? null : request.ip,
        requestId: request.id,
      });
    } catch (recordError) {
      request.log.error({ err: recordError }, 'Could not record a denied access attempt');
    }
  });
};

export const authGuardPlugin = fp(authGuard, {
  name: 'auth-guard',
  dependencies: ['@fastify/cookie'],
});
