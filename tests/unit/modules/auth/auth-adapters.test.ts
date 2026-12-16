import { describe, expect, it } from 'vitest';
import {
  ARGON2_PARAMETERS,
  createArgon2PasswordHasher,
} from '../../../../src/modules/auth/infrastructure/argon2.password-hasher.ts';
import { createCryptoSessionTokens } from '../../../../src/modules/auth/infrastructure/crypto.session-tokens.ts';
import {
  csrfTokenFor,
  isValidCsrfToken,
} from '../../../../src/modules/auth/presentation/session-cookies.ts';

describe('Argon2 password hasher', () => {
  const hasher = createArgon2PasswordHasher();

  it('hashes with Argon2id and verifies', async () => {
    const hash = await hasher.hash('correct horse battery');
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    await expect(hasher.verify(hash, 'correct horse battery')).resolves.toBe(true);
    await expect(hasher.verify(hash, 'wrong')).resolves.toBe(false);
    expect(hasher.needsRehash(hash)).toBe(false);
  });

  it('treats malformed hashes as a failed verification that needs a rehash', async () => {
    await expect(hasher.verify('not-a-hash', 'x')).resolves.toBe(false);
    expect(hasher.needsRehash('not-a-hash')).toBe(true);
  });

  it('flags hashes made with other parameters', async () => {
    const weaker = createArgon2PasswordHasher({ ...ARGON2_PARAMETERS, memoryCost: 8_192 });
    expect(hasher.needsRehash(await weaker.hash('x'))).toBe(true);
  });
});

describe('session tokens and CSRF', () => {
  const tokens = createCryptoSessionTokens();

  it('generates unique 256-bit tokens and a deterministic digest', () => {
    const a = tokens.generate();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(tokens.generate()).not.toBe(a);
    expect(tokens.digest(a)).toBe(tokens.digest(a));
    expect(tokens.digest(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('binds the CSRF token to the session token', () => {
    expect(isValidCsrfToken('s1', csrfTokenFor('s1'))).toBe(true);
    expect(isValidCsrfToken('s1', csrfTokenFor('s2'))).toBe(false);
    expect(isValidCsrfToken('s1', undefined)).toBe(false);
    expect(isValidCsrfToken('s1', '')).toBe(false);
    expect(isValidCsrfToken('s1', 'short')).toBe(false);
  });
});
