import { createHash, randomBytes } from 'node:crypto';
import type { Clock, SessionTokens } from '../application/ports/auth-ports.ts';

const TOKEN_BYTES = 32;

/** 256-bit random tokens; the database keeps only their SHA-256 (a leaked table opens nothing). */
export function createCryptoSessionTokens(): SessionTokens {
  return {
    generate: () => randomBytes(TOKEN_BYTES).toString('base64url'),
    digest: (token) => createHash('sha256').update(token, 'utf8').digest('hex'),
  };
}

export const systemClock: Clock = { now: () => new Date() };
