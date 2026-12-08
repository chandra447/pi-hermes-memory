/**
 * A transaction callback must be synchronous: otherwise the transaction would
 * commit at its first `await` and the remaining work would run outside it.
 */
export function assertNotPromise(result: unknown): void {
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    throw new TypeError('Transaction function cannot return a promise');
  }
}