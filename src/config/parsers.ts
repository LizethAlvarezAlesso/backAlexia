import { z } from 'zod';

/**
 * Zod building blocks for parsing environment variables, which always arrive as strings.
 * Kept separate so that every config section parses values the same way.
 */

/** Accepts only the literal strings "true" or "false" (no "1", "yes"...), to fail fast on typos. */
export const booleanFromString = z.enum(['true', 'false']).transform((value) => value === 'true');

export function integerFromString(options: { min: number; max: number }) {
  return z
    .string()
    .regex(/^\d+$/, 'must be a non-negative integer')
    .transform(Number)
    .pipe(z.number().int().min(options.min).max(options.max));
}

/** Comma separated list; blank entries are discarded. */
export const listFromString = z.string().transform((value) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0),
);
