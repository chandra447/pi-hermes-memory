import { runAbortable } from '../effect/boundary.ts';
import { indexDelay, waitForIndex } from '../effect/clock.ts';
import { measureLifecycle } from '../lifecycle-timing.ts';
import { DatabaseManager, isDatabaseClosedError } from '../store/db.ts';
import { indexLiveSession, indexLiveSessionAsync } from '../store/session-indexer.ts';

export const SESSION_LIVE_INDEX_DELAY_MS = 50;
export const SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS = 5000;

type SetTimeoutFn = (callback: () => void, ms: number) => unknown;

type SessionManagerSnapshot = Parameters<typeof indexLiveSession>[1];

export interface SessionLiveIndexState {
  inProgress: boolean;
  promise: Promise<void> | null;
  closed?: boolean;
  started?: boolean;
  rerun?: boolean;
  abort?: AbortController;
}

export const sessionLiveIndexState: SessionLiveIndexState = {
  inProgress: false,
  promise: null,
};

/** Stop live indexing for this session. Call before the database is closed. */
export function closeLiveSessionIndex(state: SessionLiveIndexState = sessionLiveIndexState): void {
  state.closed = true;
  state.rerun = false;
  state.abort?.abort();
}

/**
 * Report a live-index failure, except for the intentional close. The closed-DB
 * error is only reachable after `session_shutdown` closed the database, so
 * warning about it reads as a mid-session failure that never happened (#313).
 */
export function reportLiveSessionIndexError(
  error: unknown,
  warn: (message: string) => void,
): void {
  if (isDatabaseClosedError(error)) return;
  warn(`⚠️ Live session indexing failed: ${error instanceof Error ? error.message : String(error)}`);
}

export interface ScheduleLiveSessionIndexOptions {
  state?: SessionLiveIndexState;
  setTimeoutFn?: SetTimeoutFn;
  indexLiveSessionFn?: typeof indexLiveSession | typeof indexLiveSessionAsync;
  delayMs?: number;
  onError?: (error: unknown) => void;
}

type LiveIndexFn = (dbManager: DatabaseManager, manager: SessionManagerSnapshot, options?: { signal?: AbortSignal }) => unknown;

async function runCorruptionRecovered(
  dbManager: DatabaseManager,
  indexFn: LiveIndexFn,
  sessionManager: SessionManagerSnapshot,
  signal: AbortSignal,
): Promise<void> {
  const run = async () => {
    await indexFn(dbManager, sessionManager, { signal });
  };
  try {
    await run();
  } catch (error) {
    if (!DatabaseManager.isCorruptionError(error)) throw error;
    dbManager.recoverFromCorruption(error);
    await run();
  }
}

type LiveIndexPassOptions = {
  dbManager: DatabaseManager;
  indexFn: LiveIndexFn;
  sessionManager: SessionManagerSnapshot;
  signal: AbortSignal;
  state: SessionLiveIndexState;
};

async function runLiveIndexPass(options: LiveIndexPassOptions): Promise<void> {
  const { dbManager, indexFn, sessionManager, signal, state } = options;
  while (!state.closed && !signal.aborted) {
    state.rerun = false;
    state.started = true;
    await measureLifecycle('live-index.callback', () =>
      runCorruptionRecovered(dbManager, indexFn, sessionManager, signal));
    if (!state.rerun) break;
  }
}

/**
 * Schedule non-blocking indexing of the current live session.
 *
 * Pi emits message_end before it appends the finalized message to the JSONL
 * session file/session manager. Deferring briefly lets Pi persist the entry
 * first, then we index any message ids not already present in SQLite. Multiple
 * message_end events in the same window coalesce into one all-missing sync.
 */
export function scheduleLiveSessionIndex(
  dbManager: DatabaseManager,
  sessionManager: SessionManagerSnapshot,
  options: ScheduleLiveSessionIndexOptions = {},
): boolean {
  const state = options.state ?? sessionLiveIndexState;
  if (state.closed) return false;
  if (state.inProgress) {
    if (state.started) state.rerun = true;
    return false;
  }

  const indexFn = (options.indexLiveSessionFn ?? indexLiveSessionAsync) as LiveIndexFn;
  const delayMs = options.delayMs ?? SESSION_LIVE_INDEX_DELAY_MS;
  const controller = new AbortController();
  const { signal } = controller;
  state.inProgress = true;
  state.started = false;
  state.rerun = false;
  state.abort = controller;
  // Only interrupt the delay. Once a pass starts, join its cooperative cleanup.
  state.promise = runAbortable(indexDelay(delayMs, options.setTimeoutFn), signal)
    .then(() => runLiveIndexPass({ dbManager, indexFn, sessionManager, signal, state }))
    .catch(error => {
      if (!state.closed) options.onError?.(error);
    })
    .catch(() => undefined) // A failing notification must not reject the shutdown wait.
    .finally(() => {
      state.started = false;
      state.inProgress = false;
      state.rerun = false;
      state.abort = undefined;
      state.promise = null;
    });

  return true;
}

export async function waitForLiveSessionIndex(
  timeoutMs = SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS,
  state: SessionLiveIndexState = sessionLiveIndexState,
): Promise<boolean> {
  const promise = state.promise;
  if (!state.inProgress || !promise) {
    return true;
  }

  return runAbortable(waitForIndex(promise, timeoutMs));
}
