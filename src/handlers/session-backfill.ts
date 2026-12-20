import { runAbortable } from '../effect/boundary.ts';
import { indexDelay, waitForIndex } from '../effect/clock.ts';
import { measureLifecycle, measureLifecycleSync } from '../lifecycle-timing.ts';
import type { DatabaseManager } from '../store/db.ts';
import {
  indexChangedSessions,
  indexChangedSessionsAsync,
  needsBackfill,
  touchBackfillTimestamp,
  type BulkIndexResult,
} from '../store/session-indexer.ts';

export const SESSION_BACKFILL_SHUTDOWN_TIMEOUT_MS = 5000;
export const SESSION_BACKFILL_MAX_FILES = 50;

type NotifyLevel = 'info' | 'warning' | 'error';
type NotifyFn = (message: string, level: NotifyLevel) => void;

type SetTimeoutFn = (callback: () => void, ms: number) => unknown;

export interface SessionBackfillState {
  inProgress: boolean;
  promise: Promise<void> | null;
  closed?: boolean;
  abort?: AbortController;
}

export const sessionBackfillState: SessionBackfillState = {
  inProgress: false,
  promise: null,
};

/** Stop backfill scheduling and abort an in-progress pass at shutdown. */
export function closeSessionBackfill(state: SessionBackfillState = sessionBackfillState): void {
  state.closed = true;
  state.abort?.abort();
}

export interface ScheduleSessionBackfillOptions {
  notify?: NotifyFn;
  state?: SessionBackfillState;
  setTimeoutFn?: SetTimeoutFn;
  needsBackfillFn?: typeof needsBackfill;
  indexSessionsFn?: typeof indexChangedSessions | typeof indexChangedSessionsAsync;
  maxFilesToIndex?: number;
  /** First-level dirs to skip in the all-projects scan (sessionIndexExclude config). */
  sessionIndexExclude?: string[];
  touchBackfillTimestampFn?: typeof touchBackfillTimestamp;
  /**
   * Optional retention cutoff (ms epoch). Files older than this are excluded
   * from the backfill file set so that sessions pruned by retention are not
   * re-indexed and do not repeatedly schedule a startup backfill.
   */
  retentionCutoffMs?: number;
}

function formatBackfillResult(result: BulkIndexResult): string {
  const errorSuffix = result.errors.length > 0 ? ` (${result.errors.length} file error${result.errors.length === 1 ? '' : 's'})` : '';
  const nonSessionSuffix = (result.nonSessionSkipped ?? 0) > 0 ? ` (${result.nonSessionSkipped} non-session files skipped)` : '';
  const limitSuffix = result.reachedLimit ? ' (startup limit reached)' : '';
  return `🧠 Session backfill complete: ${result.sessionsIndexed} indexed, ${result.sessionsSkipped} skipped, ${result.messagesIndexed} messages${errorSuffix}${nonSessionSuffix}${limitSuffix}.`;
}

function notifyBestEffort(notify: NotifyFn | undefined, message: string, level: NotifyLevel): void {
  try {
    notify?.(message, level);
  } catch {
    // Notification failures must never affect backfill.
  }
}

type BackfillPassOptions = {
  dbManager: DatabaseManager;
  sessionsDir: string;
  state: SessionBackfillState;
  signal: AbortSignal;
  indexSessionsFn: typeof indexChangedSessions | typeof indexChangedSessionsAsync;
  maxFilesToIndex: number;
  retentionCutoffMs: number;
  sessionIndexExclude?: string[];
  touchBackfillTimestampFn: typeof touchBackfillTimestamp;
  notify?: NotifyFn;
};

async function runBackfillPass(options: BackfillPassOptions): Promise<void> {
  const {
    dbManager, sessionsDir, state, signal, indexSessionsFn,
    maxFilesToIndex, retentionCutoffMs, sessionIndexExclude,
    touchBackfillTimestampFn, notify,
  } = options;
  await measureLifecycle('session-backfill.callback', async () => {
    try {
      if (state.closed || signal.aborted) return;
      const result = await indexSessionsFn(dbManager, sessionsDir, {
        maxFilesToIndex,
        retentionCutoffMs,
        excludeDirs: sessionIndexExclude,
        signal,
      });
      if (signal.aborted) return;
      if (!result.reachedLimit) touchBackfillTimestampFn(dbManager);
      notifyBestEffort(
        notify,
        formatBackfillResult(result),
        result.errors.length > 0 || result.reachedLimit ? 'warning' : 'info',
      );
    } catch (err) {
      if (state.closed || signal.aborted) return;
      notifyBestEffort(
        notify,
        `⚠️ Session backfill failed: ${err instanceof Error ? err.message : String(err)}`,
        'warning',
      );
    }
  });
}

/**
 * Schedule a best-effort, bounded incremental backfill of unindexed Pi sessions.
 *
 * The JSONL parsing work is deferred with setTimeout(0) so session_start can
 * resolve first. The scheduled pass only parses files without matching stored
 * metadata and caps the number of files parsed per startup.
 *
 * @returns true when a backfill task was scheduled; false when it was skipped.
 */
export function scheduleSessionBackfill(
  dbManager: DatabaseManager,
  sessionsDir: string,
  options: ScheduleSessionBackfillOptions = {},
): boolean {
  const state = options.state ?? sessionBackfillState;
  const needsBackfillFn = options.needsBackfillFn ?? needsBackfill;
  const indexSessionsFn = options.indexSessionsFn ?? indexChangedSessionsAsync;
  const maxFilesToIndex = options.maxFilesToIndex ?? SESSION_BACKFILL_MAX_FILES;
  const touchBackfillTimestampFn = options.touchBackfillTimestampFn ?? touchBackfillTimestamp;
  const retentionCutoffMs = options.retentionCutoffMs ?? 0;

  if (state.closed || state.inProgress) {
    return false;
  }

  let shouldRun: boolean;
  try {
    shouldRun = measureLifecycleSync(
      'session-backfill.check',
      () => needsBackfillFn(dbManager, sessionsDir, undefined, retentionCutoffMs, options.sessionIndexExclude),
    );
  } catch (err) {
    notifyBestEffort(
      options.notify,
      `⚠️ Session backfill check failed: ${err instanceof Error ? err.message : String(err)}`,
      'warning',
    );
    return false;
  }
  if (!shouldRun) return false;

  const controller = new AbortController();
  const { signal } = controller;
  state.inProgress = true;
  state.abort = controller;
  state.promise = runAbortable(indexDelay(0, options.setTimeoutFn), signal)
    .then(() => runBackfillPass({
      dbManager, sessionsDir, state, signal, indexSessionsFn,
      maxFilesToIndex, retentionCutoffMs, sessionIndexExclude: options.sessionIndexExclude,
      touchBackfillTimestampFn, notify: options.notify,
    }))
    .catch(error => {
      if (!signal.aborted) notifyBestEffort(options.notify, `⚠️ Session backfill failed: ${error instanceof Error ? error.message : String(error)}`, 'warning');
    })
    .finally(() => {
      state.inProgress = false;
      state.abort = undefined;
      state.promise = null;
    });

  return true;
}

/**
 * First-use readiness has no shutdown deadline: the scheduled pass must settle
 * before a search can read its index. Each extension owns its own state.
 */
export async function joinSessionBackfill(state: SessionBackfillState = sessionBackfillState): Promise<void> {
  await state.promise;
}

/**
 * Wait briefly for an in-progress backfill before shutdown closes SQLite.
 *
 * @returns true if no backfill was running or it completed before the timeout;
 * false if the timeout elapsed first.
 */
export async function waitForSessionBackfill(
  timeoutMs = SESSION_BACKFILL_SHUTDOWN_TIMEOUT_MS,
  state: SessionBackfillState = sessionBackfillState,
): Promise<boolean> {
  const promise = state.promise;
  if (!state.inProgress || !promise) {
    return true;
  }

  return runAbortable(waitForIndex(promise, timeoutMs));
}
