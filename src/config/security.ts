import { z } from 'zod';
import { booleanFromString, integerFromString, listFromString } from './parsers.ts';

export interface SecurityConfig {
  readonly cors: {
    /** Exact origins allowed to call the API from a browser. Empty means no cross-origin access. */
    readonly allowedOrigins: readonly string[];
    readonly allowCredentials: boolean;
  };
  readonly rateLimit: {
    readonly enabled: boolean;
    readonly max: number;
    readonly windowMs: number;
  };
}

/** An origin is scheme://host[:port] with nothing else: no wildcard, path, query or trailing slash. */
function isExactOrigin(value: string): boolean {
  // WHATWG URL parsing accepts "*" inside host names, so wildcards are rejected explicitly.
  if (value.includes('*')) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
  } catch {
    return false;
  }
}

export const securityEnvSchema = z.object({
  CORS_ALLOWED_ORIGINS: listFromString
    .default([])
    .refine(
      (origins) => origins.every(isExactOrigin),
      'every entry must be an exact origin such as https://app.example.com (no "*", path or trailing slash)',
    ),
  CORS_ALLOW_CREDENTIALS: booleanFromString.default(true),
  RATE_LIMIT_ENABLED: booleanFromString.default(true),
  RATE_LIMIT_MAX: integerFromString({ min: 1, max: 1_000_000 }).default(300),
  RATE_LIMIT_WINDOW_MS: integerFromString({ min: 1_000, max: 3_600_000 }).default(60_000),
});

export type SecurityEnv = z.infer<typeof securityEnvSchema>;

export function toSecurityConfig(env: SecurityEnv): SecurityConfig {
  return {
    cors: {
      allowedOrigins: env.CORS_ALLOWED_ORIGINS,
      allowCredentials: env.CORS_ALLOW_CREDENTIALS,
    },
    rateLimit: {
      enabled: env.RATE_LIMIT_ENABLED,
      max: env.RATE_LIMIT_MAX,
      windowMs: env.RATE_LIMIT_WINDOW_MS,
    },
  };
}
