import { hash, verify } from '@node-rs/argon2';
import type { PasswordHasher } from '../application/ports/auth-ports.ts';

/**
 * Argon2id with the OWASP minimum (19 MiB, 2 passes, 1 lane). Raising the parameters later is
 * safe: `needsRehash` flags old hashes and the next successful sign-in replaces them.
 */
export interface Argon2Parameters {
  readonly memoryCost: number;
  readonly timeCost: number;
  readonly parallelism: number;
}

export const ARGON2_PARAMETERS: Argon2Parameters = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
};

const PHC_PATTERN = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$/;

export function createArgon2PasswordHasher(
  parameters: Argon2Parameters = ARGON2_PARAMETERS,
): PasswordHasher {
  return {
    hash: (password) => hash(password, { ...parameters }),
    async verify(passwordHash, password) {
      try {
        return await verify(passwordHash, password);
      } catch {
        // A malformed stored hash is a failed verification, never a crash or a leak.
        return false;
      }
    },
    needsRehash(passwordHash) {
      const match = PHC_PATTERN.exec(passwordHash);
      if (match === null) return true;
      const [, memory, time, lanes] = match.map(Number);
      return (
        memory !== parameters.memoryCost ||
        time !== parameters.timeCost ||
        lanes !== parameters.parallelism
      );
    },
  };
}
