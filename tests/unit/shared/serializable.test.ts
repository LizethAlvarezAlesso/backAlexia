import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../../../src/shared/database/postgres.ts';
import {
  inSerializableTransaction,
  pgErrorCode,
} from '../../../src/shared/database/serializable.ts';

function pgError(code: string): Error {
  return Object.assign(new Error(`pg ${code}`), { code });
}

/** A database whose transactions fail with the given errors, then succeed. */
function flakyDatabase(failures: readonly Error[]) {
  const queue = [...failures];
  const transaction = vi.fn((work: (tx: unknown) => Promise<unknown>, config: unknown) => {
    expect(config).toEqual({ isolationLevel: 'serializable' });
    const next = queue.shift();
    return next === undefined ? work('tx') : Promise.reject(next);
  });
  return { db: { transaction } as unknown as Database, transaction };
}

describe('inSerializableTransaction', () => {
  it('reruns the whole transaction after a serialization failure or a deadlock', async () => {
    const { db, transaction } = flakyDatabase([pgError('40001'), pgError('40P01')]);
    await expect(
      inSerializableTransaction(db, () => Promise.resolve('done'), { maxBackoffMs: 1 }),
    ).resolves.toBe('done');
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it('gives up after the allowed attempts and rethrows the last error', async () => {
    const { db, transaction } = flakyDatabase([pgError('40001'), pgError('40001')]);
    await expect(
      inSerializableTransaction(db, () => Promise.resolve('done'), {
        attempts: 2,
        maxBackoffMs: 1,
      }),
    ).rejects.toMatchObject({ code: '40001' });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('never retries other errors (constraints, guards, business errors)', async () => {
    const { db, transaction } = flakyDatabase([pgError('AL001')]);
    await expect(
      inSerializableTransaction(db, () => Promise.resolve('done'), { maxBackoffMs: 1 }),
    ).rejects.toMatchObject({ code: 'AL001' });
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('reads the SQLSTATE from the cause chain', () => {
    const wrapped = new Error('query failed', { cause: pgError('40001') });
    expect(pgErrorCode(wrapped)).toBe('40001');
    expect(pgErrorCode(new Error('plain'))).toBeUndefined();
    expect(pgErrorCode('not an error')).toBeUndefined();
  });
});
