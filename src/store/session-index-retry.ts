import * as Effect from 'effect/Effect';
import { runAbortable } from '../effect/boundary.ts';
import { isDatabaseBusyError } from './db.ts';

/** Retry a synchronous write operation on SQLite busy/locked errors. */
export async function runWithBusyRetry<T>(
  operation: () => T,
  delaysMs: readonly number[],
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return operation();
    } catch (error) {
      if (!isDatabaseBusyError(error) || attempt >= delaysMs.length) throw error;
      await runAbortable(Effect.sleep(delaysMs[attempt]!), signal);
    }
  }
}
