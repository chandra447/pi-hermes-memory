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
    try {
      return operation();
    } catch (error) {
      if (!isDatabaseBusyError(error) || attempt >= delaysMs.length) throw error;
      if (signal?.aborted) throw abortError(signal);
      await runAbortable(Effect.sleep(delaysMs[attempt]!), signal);
    }
  }
}

function abortError(signal: AbortSignal): unknown {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}
