import { Type } from 'typebox';
import { ProblemDetailsSchema } from '../../../shared/http/problem-details.ts';
import { EntityId } from '../../../shared/http/entity-id.ts';

export const LoginBody = Type.Object(
  {
    email: Type.String({
      minLength: 1,
      maxLength: 254,
      description: 'Email or username (case-insensitive).',
    }),
    // Policy is checked when a password is set; here only an upper bound against abuse.
    password: Type.String({ minLength: 1, maxLength: 1024 }),
    rememberMe: Type.Optional(
      Type.Boolean({ description: 'Keep the cookie after the browser closes.' }),
    ),
  },
  { additionalProperties: false },
);

const SessionUser = Type.Object(
  {
    id: EntityId,
    username: Type.String(),
    email: Type.String(),
    firstName: Type.String(),
    lastName: Type.String(),
    emailVerified: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const SessionView = Type.Object(
  {
    user: SessionUser,
    /** Names of the roles currently assigned, for display only (authorize with permissions). */
    roles: Type.Array(Type.String()),
    /** Effective permission codes, e.g. "admin.users.read". Resolved from PostgreSQL. */
    permissions: Type.Array(Type.String()),
    mustChangePassword: Type.Boolean(),
  },
  { additionalProperties: false },
);

const tags = ['auth'];

export const loginRouteSchema = {
  tags,
  summary: 'Sign in with email and password',
  description:
    'Opens a server-side session and sets two cookies: the HttpOnly session cookie and ' +
    'XSRF-TOKEN, whose value must be sent back in X-XSRF-TOKEN on state-changing requests.',
  body: LoginBody,
  response: {
    200: SessionView,
    400: ProblemDetailsSchema,
    401: ProblemDetailsSchema,
    403: ProblemDetailsSchema,
    429: ProblemDetailsSchema,
  },
} as const;

export const logoutRouteSchema = {
  tags,
  summary: 'Sign out',
  description: 'Revokes the current session and clears its cookies. Requires X-XSRF-TOKEN.',
  response: {
    204: Type.Null({ description: 'Signed out' }),
    401: ProblemDetailsSchema,
    403: ProblemDetailsSchema,
  },
} as const;

export const changePasswordRouteSchema = {
  tags,
  summary: 'Change my password',
  description:
    'Replaces the password of the signed-in person (also a temporary one) and closes their other sessions. Requires X-XSRF-TOKEN.',
  body: Type.Object(
    {
      currentPassword: Type.String({ minLength: 1, maxLength: 1024 }),
      newPassword: Type.String({ minLength: 1, maxLength: 1024 }),
    },
    { additionalProperties: false },
  ),
  response: {
    204: Type.Null({ description: 'Password changed' }),
    400: ProblemDetailsSchema,
    401: ProblemDetailsSchema,
    403: ProblemDetailsSchema,
    429: ProblemDetailsSchema,
  },
} as const;

export const meRouteSchema = {
  tags,
  summary: 'Current session',
  description: 'The signed-in user and their effective permissions. 401 when signed out.',
  response: { 200: SessionView, 401: ProblemDetailsSchema },
} as const;
