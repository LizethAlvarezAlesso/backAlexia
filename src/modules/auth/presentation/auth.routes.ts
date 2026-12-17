import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import type { AuthConfig } from '../../../config/auth.ts';
import { AuthenticationError } from '../../../shared/errors/index.ts';
import type { LoginWithPassword } from '../application/login-with-password.use-case.ts';
import type { ChangeOwnPassword } from '../application/change-password.use-case.ts';
import type { GetCurrentUser, Logout } from '../application/session.use-cases.ts';
import type { UserAccount } from '../domain/user-account.ts';
import { requirePrincipal } from './auth-guard.plugin.ts';
import {
  changePasswordRouteSchema,
  loginRouteSchema,
  logoutRouteSchema,
  meRouteSchema,
} from './auth.schemas.ts';
import { clearSessionCookies, setSessionCookies } from './session-cookies.ts';

export interface AuthRoutesOptions {
  readonly loginWithPassword: LoginWithPassword;
  readonly logout: Logout;
  readonly getCurrentUser: GetCurrentUser;
  readonly changeOwnPassword: ChangeOwnPassword;
  readonly session: AuthConfig['session'];
}

/** Brute-force brake per client IP, on top of the per-account lockout. */
const LOGIN_RATE_LIMIT = { max: 10, timeWindow: 60_000 } as const;
const USER_AGENT_MAX_LENGTH = 512;

function requestContext(request: FastifyRequest) {
  const userAgent = request.headers['user-agent'];
  return {
    ipAddress: request.ip === '' ? null : request.ip,
    userAgent: userAgent === undefined ? null : userAgent.slice(0, USER_AGENT_MAX_LENGTH),
  };
}

function toSessionUser(user: UserAccount) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    emailVerified: user.emailVerified,
  };
}

/** HTTP adapter for the auth use cases: no business rules live here. */
export const authRoutes: FastifyPluginAsyncTypebox<AuthRoutesOptions> = async (app, options) => {
  app.post(
    '/login',
    { schema: loginRouteSchema, config: { public: true, rateLimit: LOGIN_RATE_LIMIT } },
    async (request, reply) => {
      const result = await options.loginWithPassword({
        login: request.body.email,
        password: request.body.password,
        ...requestContext(request),
      });
      setSessionCookies(reply, options.session, {
        token: result.sessionToken,
        expiresAt: result.expiresAt,
        persistent: request.body.rememberMe === true,
      });
      return {
        user: toSessionUser(result.user),
        roles: [...result.roles],
        permissions: [...result.permissions],
        mustChangePassword: result.mustChangePassword,
      };
    },
  );

  app.post(
    '/logout',
    { schema: logoutRouteSchema, config: { allowsPendingPasswordChange: true } },
    async (request, reply) => {
      await options.logout(requirePrincipal(request), requestContext(request));
      clearSessionCookies(reply, options.session);
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/password',
    {
      schema: changePasswordRouteSchema,
      config: { allowsPendingPasswordChange: true, rateLimit: LOGIN_RATE_LIMIT },
    },
    async (request, reply) => {
      await options.changeOwnPassword(requirePrincipal(request), {
        currentPassword: request.body.currentPassword,
        newPassword: request.body.newPassword,
        ...requestContext(request),
      });
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/me',
    { schema: meRouteSchema, config: { allowsPendingPasswordChange: true } },
    async (request) => {
      const principal = requirePrincipal(request);
      const current = await options.getCurrentUser(principal);
      if (current === null) throw new AuthenticationError();
      return {
        user: toSessionUser(current.user),
        roles: [...current.roles],
        permissions: [...current.permissions],
        mustChangePassword: principal.mustChangePassword,
      };
    },
  );
};
