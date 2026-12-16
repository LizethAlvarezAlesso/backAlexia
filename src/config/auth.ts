import { z } from 'zod';
import { booleanFromString, integerFromString } from './parsers.ts';

export interface AuthConfig {
  readonly session: {
    /** `__Host-` prefix: the browser only accepts it with Secure, Path=/ and no Domain. */
    readonly cookieName: string;
    readonly cookieSecure: boolean;
    /** A session ends after this much inactivity... */
    readonly idleTimeoutMinutes: number;
    /** ...and in any case this long after sign-in. */
    readonly absoluteTimeoutHours: number;
  };
  readonly login: {
    readonly maxFailedAttempts: number;
    readonly lockoutMinutes: number;
  };
}

export const authEnvSchema = z.object({
  SESSION_COOKIE_NAME: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, 'letters, digits, "_" and "-" only')
    .default('__Host-session'),
  SESSION_COOKIE_SECURE: booleanFromString.default(true),
  SESSION_IDLE_TIMEOUT_MINUTES: integerFromString({ min: 5, max: 24 * 60 }).default(60),
  SESSION_ABSOLUTE_TIMEOUT_HOURS: integerFromString({ min: 1, max: 24 * 30 }).default(12),
  LOGIN_MAX_FAILED_ATTEMPTS: integerFromString({ min: 3, max: 20 }).default(5),
  LOGIN_LOCKOUT_MINUTES: integerFromString({ min: 1, max: 24 * 60 }).default(15),
});

export type AuthEnv = z.infer<typeof authEnvSchema>;

export function toAuthConfig(env: AuthEnv): AuthConfig {
  return {
    session: {
      cookieName: env.SESSION_COOKIE_NAME,
      cookieSecure: env.SESSION_COOKIE_SECURE,
      idleTimeoutMinutes: env.SESSION_IDLE_TIMEOUT_MINUTES,
      absoluteTimeoutHours: env.SESSION_ABSOLUTE_TIMEOUT_HOURS,
    },
    login: {
      maxFailedAttempts: env.LOGIN_MAX_FAILED_ATTEMPTS,
      lockoutMinutes: env.LOGIN_LOCKOUT_MINUTES,
    },
  };
}
