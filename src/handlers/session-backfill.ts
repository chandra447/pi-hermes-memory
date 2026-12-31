import { runAbortable } from '../effect/boundary.ts';
import { indexDelay, waitForIndex } from '../effect/clock.ts';
import { measureLifecycle } from '../lifecycle-timing.ts';
import type { ReportProgress } from '../maintenance.ts';
import type { DatabaseManager } from '../store/db.ts';
import {
  indexChangedSessions,
  indexChangedSessionsAsync,
  needsBackfill,
  touchBackfillTimestamp,
  type BulkIndexResult,
} from '../store/session-indexer.ts';
import { runSessionHistory, type SessionHistoryRunOutcome } from '../store/session-history-owner.ts';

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
  /** Stable retention policy input for cross-process scope compatibility. */
  retentionDays?: number;
  /** Active project's first-level session directory, prioritized during discovery. */
  activeProjectDir?: string;
  onProgress?: ReportProgress;
  /** Local pause gate (and shutdown interruption). Pause preserves checkpoints. */
  signal?: AbortSignal;
  leaseStaleMs?: number;
  leaseHeartbeatMs?: number;
  pollIntervalMs?: number;
  progressIntervalMs?: number;
  now?: () => number;
  batchYield?: () => Promise<void>;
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

function hasReportableWork(result: BulkIndexResult | undefined): result is BulkIndexResult {
  return Boolean(
    result
    && (result.sessionsProcessed > 0
      || result.sessionsIndexed > 0
      || result.messagesIndexed > 0
      || result.errors.length > 0),
  );
}

function notifyOutcome(outcome: SessionHistoryRunOutcome, notify: NotifyFn | undefined): void {
  if (outcome.status === 'complete' && hasReportableWork(outcome.result)) {
    notifyBestEffort(notify, formatBackfillResult(outcome.result), 'info');
    return;
  }
  if (outcome.status === 'partial-failed' && outcome.result) {
    notifyBestEffort(notify, formatBackfillResult(outcome.result), 'warning');
    return;
  }
  if (outcome.status === 'failed') {
    const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    notifyBestEffort(
      notify,
      outcome.errorKind === 'preflight'
        ? `⚠️ Session backfill check failed: ${message}`
        : `⚠️ Session backfill failed: ${message}`,
      'warning',
    );
  }
}

function reportUnexpectedFailure(
  error: unknown,
  onProgress: ReportProgress | undefined,
): void {
  try {
    onProgress?.({ phase: 'failed', done: 0, reason: 'unknown' });
  } catch {
    // UI callbacks must never affect scheduling.
  }
}

function reportPreStartPause(onProgress: ReportProgress | undefined): void {
  try {
    onProgress?.({ phase: 'paused', done: 0, reason: 'cancelled' });
  } catch {
    // UI callbacks must never affect scheduling.
  }
}

/**
 * Schedule a best-effort, bounded incremental backfill of unindexed Pi sessions.
 *
 * Discovery, eligibility checks and imports are deferred with setTimeout(0) so
 * session_start resolves first. All preflight work runs in the deferred task.
 */
export function scheduleSessionBackfill(
  dbManager: DatabaseManager,
  sessionsDir: string,
  options: ScheduleSessionBackfillOptions = {},
): boolean {
  const state = options.state ?? sessionBackfillState;
  if (state.closed || state.inProgress || options.signal?.aborted) {
    return false;
  }

  const startedAt = (options.now ?? Date.now)();
  const controller = new AbortController();
  const { signal } = controller;
  const onExternalAbort = (): void => { controller.abort(options.signal?.reason); };
  if (options.signal) {
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  state.inProgress = true;
  state.abort = controller;
  const task = runAbortable(indexDelay(0, options.setTimeoutFn), signal)
    .then(async () => {
      if (state.closed) return;
      await measureLifecycle('session-backfill.callback', async () => {
        const outcome = await runSessionHistory(dbManager, {
          sessionsDir,
          activeProjectDir: options.activeProjectDir,
          retentionCutoffMs: options.retentionCutoffMs,
          retentionDays: options.retentionDays,
          excludeDirs: options.sessionIndexExclude,
          mode: 'incremental',
          maxFilesPerBatch: options.maxFilesToIndex ?? SESSION_BACKFILL_MAX_FILES,
          signal,
          isClosed: () => Boolean(state.closed),
          onProgress: options.onProgress,
          needsBackfillFn: options.needsBackfillFn,
          indexSessionsFn: options.indexSessionsFn,
          touchBackfillTimestampFn: options.touchBackfillTimestampFn,
          leaseStaleMs: options.leaseStaleMs,
          leaseHeartbeatMs: options.leaseHeartbeatMs,
          pollIntervalMs: options.pollIntervalMs,
          progressIntervalMs: options.progressIntervalMs,
          now: options.now,
          startedAt,
          batchYield: options.batchYield,
        });
        notifyOutcome(outcome, options.notify);
      });
    })
    .catch(error => {
      if (state.closed) return;
      if (options.signal?.aborted) {
        reportPreStartPause(options.onProgress);
        return;
      }
      reportUnexpectedFailure(error, options.onProgress);
      notifyBestEffort(
        options.notify,
        `⚠️ Session backfill failed: ${error instanceof Error ? error.message : String(error)}`,
        'warning',
      );
    })
    .finally(() => {
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (state.promise === task) {
        state.inProgress = false;
        state.abort = undefined;
        state.promise = null;
      }
    });

  state.promise = task;
  return true;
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
