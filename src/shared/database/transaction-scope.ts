import type { TransactionScope } from '../domain/domain-event.ts';
import type { Transaction } from './serializable.ts';

/**
 * Bridges Drizzle transactions and the opaque `TransactionScope` of the domain (ADR-016).
 * A scope is a fresh object mapped to its transaction; once the transaction callback ends the
 * scope is closed, so a scope that leaked out of its transaction cannot be used to write.
 */
const transactions = new WeakMap<TransactionScope, Transaction>();

export class TransactionScopeError extends Error {
  override readonly name = 'TransactionScopeError';
}

/** Runs `work` with a scope bound to `tx`; the scope is unusable after `work` settles. */
export async function withTransactionScope<T>(
  tx: Transaction,
  work: (scope: TransactionScope) => Promise<T>,
): Promise<T> {
  const scope = Object.freeze({}) as TransactionScope;
  transactions.set(scope, tx);
  try {
    return await work(scope);
  } finally {
    transactions.delete(scope);
  }
}

/** The transaction behind a scope. Throws if the scope is unknown or already closed. */
export function transactionOf(scope: TransactionScope): Transaction {
  const tx = transactions.get(scope);
  if (tx === undefined) {
    throw new TransactionScopeError('The transaction scope is not open.');
  }
  return tx;
}
