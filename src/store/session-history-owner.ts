import { createHash, randomUUID } from 'node:crypto';
import * as Effect from 'effect/Effect';
import { makeTaskOwner, runAbortable, type TaskOwner } from '../effect/boundary.ts';
import { clockFromSeams } from '../effect/clock.ts';
import path from 'node:path';
import type { MaintenanceProgress, ReportProgress } from '../maintenance.ts';
import { AtomicLockCoordinator, type AtomicLockLease } from './atomic-lock-coordinator.ts';
import { canonicalStoragePathSync } from './canonical-storage-path.ts';
import { DatabaseManager, isDatabaseClosedError } from './db.ts';
import { discoverSessionHistory, type SessionDiscoverySummary } from './session-discovery.ts';
import {
  applySessionCandidateImportEvent,
  indexChangedSessions,
  indexChangedSessionsAsync,
  indexSessionCandidatesAsync,
  isBackfillCompletionFresh,
  isSessionPublicationFenceError,
  needsBackfill,
  pruneMissingFailurePaths,
  SessionPublicationFenceError,
  touchBackfillTimestamp,
  type BulkIndexResult,
  type SessionCandidateImportEvent,
  yieldToEventLoop,
} from './session-indexer.ts';
import { openSqliteDatabase, type SqliteDatabase } from './sqlite/index.ts';

export const SESSION_HISTORY_RUN_KEY = 'session_history_run_v1';
export const SESSION_HISTORY_LEASE_PREFIX = 'session-history:';
export const SESSION_HISTORY_LEASE_STALE_MS = 15_000;
export const SESSION_HISTORY_PROGRESS_INTERVAL_MS = 1000;
export const SESSION_HISTORY_RECORD_THROTTLE_MS = 250;
export const SESSION_HISTORY_POLL_MS = 100;

type RunPhase = 'discovering' | 'indexing' | 'paused' | 'failed' | 'complete';
type Reason = NonNullable<MaintenanceProgress['reason']>;
const wallTime = clockFromSeams().currentTimeMillisUnsafe;

const RUN_PHASES = new Set<RunPhase>(['discovering', 'indexing', 'paused', 'failed', 'complete']);
const ACTIVE_PHASES = new Set<RunPhase>(['discovering', 'indexing']);
const PROGRESS_PHASES = new Set<MaintenanceProgress['phase']>([
  'discovering', 'indexing', 'consolidating', 'paused', 'failed', 'complete', 'recovering', 'idle',
]);
const REASONS = new Set<Reason>(['deadline', 'provider', 'storage', 'cancelled', 'invalid', 'unknown', 'no-progress']);

interface StoredSessionHistoryRun {
  version: 1;
  generation: string;
  scopeFingerprint: string;
  phase: RunPhase;
  done: number;
  total?: number;
  reason?: Reason;
  updatedAt: number;
  leaseStaleMs: number;
  ownerTokenHash: string;
}

export interface SessionHistoryProgressSnapshot extends MaintenanceProgress {
  generation: string;
  scopeFingerprint: string;
  updatedAt: number;
}

export interface SessionHistoryScopeOptions {
  projectDir?: string;
  retentionCutoffMs?: number;
  retentionDays?: number;
  excludeDirs?: string[];
}

export interface SessionHistoryScope {
  scopeFingerprint: string;
  canonicalDbPath: string;
  lockDbPath: string;
  lockKey: string;
  root: string;
  projectDir: string | null;
  projection: string;
  retention: string;
  exclusions: string[];
}

export interface SessionHistoryRunOptions extends SessionHistoryScopeOptions {
  sessionsDir: string;
  activeProjectDir?: string;
  mode: 'incremental' | 'manual';
  maxFilesPerBatch?: number;
  signal?: AbortSignal;
  isClosed?: () => boolean;
  onProgress?: ReportProgress;
  needsBackfillFn?: typeof needsBackfill;
  indexSessionsFn?: typeof indexChangedSessions | typeof indexChangedSessionsAsync;
  touchBackfillTimestampFn?: typeof touchBackfillTimestamp;
  leaseStaleMs?: number;
  leaseHeartbeatMs?: number;
  pollIntervalMs?: number;
  progressIntervalMs?: number;
  now?: () => number;
  startedAt?: number;
  onDiscovery?: (summary: SessionDiscoverySummary) => void;
  batchYield?: () => Promise<void>;
}

export interface SessionHistoryRunOutcome {
  status: 'complete' | 'no-work' | 'reused' | 'paused' | 'closed' | 'partial-failed' | 'failed' | 'ownership-lost';
  result?: BulkIndexResult;
  error?: unknown;
  errorKind?: 'preflight' | 'index';
}

function runImmediateTransaction<T>(db: SqliteDatabase, work: () => T): T {
  let active = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    active = true;
    const result = work();
    db.exec('COMMIT');
    active = false;
    return result;
  } catch (error) {
    if (active) {
      try { db.exec('ROLLBACK'); } catch { /* connection may have closed */ }
    }
    throw error;
  }
}

function isReason(value: unknown): value is Reason {
  return typeof value === 'string' && REASONS.has(value as Reason);
}

function isRunPhase(value: unknown): value is RunPhase {
  return typeof value === 'string' && RUN_PHASES.has(value as RunPhase);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && Number.isInteger(value);
}

function sanitizeProgress(progress: MaintenanceProgress): MaintenanceProgress {
  const phase = PROGRESS_PHASES.has(progress.phase) ? progress.phase : 'idle';
  const next: MaintenanceProgress = {
    phase,
    done: Number.isFinite(progress.done) ? Math.max(0, Math.trunc(progress.done)) : 0,
  };
  if (progress.total !== undefined && Number.isFinite(progress.total)) {
    next.total = Math.max(0, Math.trunc(progress.total));
  }
  if (isReason(progress.reason)) next.reason = progress.reason;
  if (progress.remote === true) next.remote = true;
  return next;
}

function parseStoredRun(value: unknown): StoredSessionHistoryRun | null {
  if (typeof value !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!('version' in parsed) || parsed.version !== 1) return null;
  if (!('generation' in parsed) || typeof parsed.generation !== 'string' || parsed.generation.length === 0) return null;
  if (!('scopeFingerprint' in parsed) || typeof parsed.scopeFingerprint !== 'string' || parsed.scopeFingerprint.length === 0) return null;
  if (!('phase' in parsed) || !isRunPhase(parsed.phase)) return null;
  if (!('done' in parsed) || !isNonNegativeInteger(parsed.done)) return null;
  if (!('updatedAt' in parsed) || typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt)) return null;
  if (!('leaseStaleMs' in parsed) || typeof parsed.leaseStaleMs !== 'number' || !Number.isFinite(parsed.leaseStaleMs) || parsed.leaseStaleMs <= 0) return null;
  if (!('ownerTokenHash' in parsed) || typeof parsed.ownerTokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.ownerTokenHash)) return null;
  let total: number | undefined;
  if ('total' in parsed && parsed.total !== undefined) {
    if (!isNonNegativeInteger(parsed.total)) return null;
    total = parsed.total;
  }
  let reason: Reason | undefined;
  if ('reason' in parsed && parsed.reason !== undefined) {
    if (!isReason(parsed.reason)) return null;
    reason = parsed.reason;
  }
  const record: StoredSessionHistoryRun = {
    version: 1,
    generation: parsed.generation,
    scopeFingerprint: parsed.scopeFingerprint,
    phase: parsed.phase,
    done: parsed.done,
    updatedAt: parsed.updatedAt,
    leaseStaleMs: parsed.leaseStaleMs,
    ownerTokenHash: parsed.ownerTokenHash,
  };
  if (total !== undefined) record.total = total;
  if (reason !== undefined) record.reason = reason;
  return record;
}

function readStoredRun(dbManager: DatabaseManager): StoredSessionHistoryRun | null {
  try {
    const db = dbManager.getDb();
    const row = db.prepare('SELECT value FROM extension_metadata WHERE key = ?').get(SESSION_HISTORY_RUN_KEY) as { value: string } | undefined;
    return parseStoredRun(row?.value);
  } catch {
    return null;
  }
}

function resolveHistoryIdentity(dbManager: DatabaseManager): {
  canonicalDbPath: string;
  lockDbPath: string;
  lockKey: string;
} {
  const canonicalDbPath = canonicalStoragePathSync(dbManager.getPath());
  return {
    canonicalDbPath,
    lockDbPath: path.join(path.dirname(canonicalDbPath), '.pi-hermes-locks.sqlite'),
    lockKey: `${SESSION_HISTORY_LEASE_PREFIX}${canonicalDbPath}`,
  };
}

function pidIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

interface LockOwnerRow {
  token: string;
  pid: number;
  acquired_at: number;
}

function readLockOwner(lockDbPath: string, lockKey: string): LockOwnerRow | null {
  try {
    const lockDb = openSqliteDatabase(lockDbPath, { readonly: true, fileMustExist: true, timeout: 100 });
    try {
      const row = lockDb.prepare('SELECT token, pid, acquired_at FROM locks WHERE lock_key = ?').get(lockKey) as LockOwnerRow | undefined;
      return row ?? null;
    } finally {
      lockDb.close();
    }
  } catch {
    return null;
  }
}

function leaseMatchesRecord(
  dbManager: DatabaseManager,
  record: StoredSessionHistoryRun,
  lockKey: string,
  lockDbPath: string,
  nowMs: number,
  excludeLocalProcess = true,
): boolean {
  if (!ACTIVE_PHASES.has(record.phase)) return false;
  const row = readLockOwner(lockDbPath, lockKey);
  if (!row) return false;
  if (excludeLocalProcess && row.pid === process.pid) return false;
  const tokenHash = createHash('sha256').update(row.token).digest('hex');
  if (tokenHash !== record.ownerTokenHash) return false;
  if (!pidIsAlive(row.pid)) return false;
  return nowMs - row.acquired_at < record.leaseStaleMs;
}


/** Sanitized stored progress snapshot, including completed/paused/failed records. */
export function readSessionHistoryProgress(
  dbManager: DatabaseManager,
  now = wallTime(),
): SessionHistoryProgressSnapshot | null {
  if (!dbManager.exists()) return null;
  const record = readStoredRun(dbManager);
  if (!record) return null;
  const progress = sanitizeProgress({
    phase: record.phase,
    done: record.done,
    ...(record.total !== undefined ? { total: record.total } : {}),
    ...(record.reason !== undefined ? { reason: record.reason } : {}),
  });
  return {
    ...progress,
    generation: record.generation,
    scopeFingerprint: record.scopeFingerprint,
    updatedAt: record.updatedAt,
  };
}

/**
 * Read another process's live session-history progress only when its lease is
 * still fresh and matches the published generation. Returns null otherwise.
 */
export function readActiveSessionHistoryProgress(
  dbManager: DatabaseManager,
  now = wallTime(),
): MaintenanceProgress | null {
  if (!dbManager.exists()) return null;
  const record = readStoredRun(dbManager);
  if (!record || !ACTIVE_PHASES.has(record.phase)) return null;
  const identity = resolveHistoryIdentity(dbManager);
  if (!leaseMatchesRecord(dbManager, record, identity.lockKey, identity.lockDbPath, now)) return null;
  return sanitizeProgress({
    phase: record.phase,
    done: record.done,
    ...(record.total !== undefined ? { total: record.total } : {}),
    ...(record.reason !== undefined ? { reason: record.reason } : {}),
    remote: true,
  });
}

export function createSessionHistoryScope(
  dbManager: DatabaseManager,
  sessionsDir: string,
  options: SessionHistoryScopeOptions = {},
): SessionHistoryScope {
  const root = canonicalStoragePathSync(path.resolve(sessionsDir));
  const projectDir = options.projectDir ?? null;
  const exclusions = [...new Set((options.excludeDirs ?? []).map((value) => value.trim()).filter(Boolean))].sort();
  const retentionDays = options.retentionDays ?? 0;
  const retention = retentionDays > 0
    ? `days:${retentionDays}`
    : (options.retentionCutoffMs ?? 0) > 0
      ? `cutoff:${options.retentionCutoffMs}`
      : 'none';
  const projection = dbManager.sessionProjectionKey;
  const identity = resolveHistoryIdentity(dbManager);
  const fingerprint = createHash('sha256').update(JSON.stringify({
    version: 1,
    root,
    projectDir,
    projection,
    retention,
    exclusions,
  })).digest('hex');
  return {
    scopeFingerprint: fingerprint,
    ...identity,
    root,
    projectDir,
    projection,
    retention,
    exclusions,
  };
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

function classifyFailureReason(error: unknown): Reason {
  if (isDatabaseClosedError(error)) return 'storage';
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
    if (code.startsWith('SQLITE_') || /database|sqlite|storage/i.test(error.message)) return 'storage';
  }
  return 'unknown';
}

class ProgressReporter {
  private lastEmitAt = -Infinity;
  private pending = false;
  private latest: MaintenanceProgress | null = null;
  private stopped = false;
  private last?: MaintenanceProgress;

  constructor(
    private readonly timers: TaskOwner,
    private readonly onProgress: ReportProgress | undefined,
    private readonly intervalMs: number,
    private readonly now: () => number,
  ) {}

  report(progress: MaintenanceProgress): void {
    if (this.stopped || !this.onProgress) return;
    const last = this.last;
    if (last && last.phase === progress.phase && last.done === progress.done &&
        last.total === progress.total && last.remote === progress.remote && last.reason === progress.reason) return;
    this.latest = progress;
    if (this.pending) return;
    const remaining = this.intervalMs - (this.now() - this.lastEmitAt);
    if (remaining <= 0) return this.emit(progress);
    this.pending = true;
    this.timers.fork(Effect.sleep(remaining).pipe(Effect.andThen(Effect.sync(() => {
      this.pending = false;
      if (!this.stopped && this.latest) this.emit(this.latest);
    }))));
  }

  final(progress: MaintenanceProgress): void {
    if (!this.stopped) this.emit(progress);
    this.stop();
  }

  stop(): void {
    this.stopped = true;
    this.latest = null;
  }

  private emit(progress: MaintenanceProgress): void {
    this.lastEmitAt = this.now();
    this.last = progress;
    this.latest = null;
    try {
      this.onProgress?.(progress);
    } catch {
      // UI callbacks must never affect indexing.
    }
  }
}

interface OwnerHandle {
  generation: string;
  lost: boolean;
  lostSignal: AbortSignal;
  assertOwned: () => void;
  writeRecord: (progress: MaintenanceProgress, touchFn?: typeof touchBackfillTimestamp) => void;
  release: () => void;
}

function createOwnerHandle(
  dbManager: DatabaseManager,
  scope: SessionHistoryScope,
  coordinator: AtomicLockCoordinator,
  lease: AtomicLockLease,
  options: { leaseStaleMs: number; leaseHeartbeatMs: number; now: () => number; timers: TaskOwner },
): OwnerHandle {
  const generation = randomUUID();
  const ownerTokenHash = createHash('sha256').update(lease.token).digest('hex');
  const heartbeatMs = Math.max(10, options.leaseHeartbeatMs);
  const lostController = new AbortController();
  let lost = false;
  let released = false;

  const markLost = (): void => {
    if (!lost) {
      lost = true;
      lostController.abort(new SessionPublicationFenceError());
    }
  };

  const createRecord = (progress: MaintenanceProgress): StoredSessionHistoryRun => {
    const clean = sanitizeProgress(progress);
    if (!isRunPhase(clean.phase)) {
      throw new Error(`Unsupported session history progress phase: ${clean.phase}`);
    }
    const record: StoredSessionHistoryRun = {
      version: 1,
      generation,
      scopeFingerprint: scope.scopeFingerprint,
      phase: clean.phase,
      done: clean.done,
      updatedAt: options.now(),
      leaseStaleMs: options.leaseStaleMs,
      ownerTokenHash,
    };
    if (clean.total !== undefined) record.total = clean.total;
    if (clean.reason !== undefined) record.reason = clean.reason;
    return record;
  };

  const assertOwned = (): void => {
    if (lost) throw new SessionPublicationFenceError();
    const db = dbManager.getDb();
    // Runs several times per file, and each renewal is a disk commit. A lease
    // renewed within one heartbeat only needs the ownership read.
    if (!coordinator.isCurrentOwner(scope.lockKey, lease.token, heartbeatMs) && !lease.renew()) {
      markLost();
      throw new SessionPublicationFenceError();
    }
    const row = db.prepare('SELECT value FROM extension_metadata WHERE key = ?').get(SESSION_HISTORY_RUN_KEY) as { value: string } | undefined;
    const current = parseStoredRun(row?.value);
    if (!current || current.generation !== generation) {
      markLost();
      throw new SessionPublicationFenceError();
    }
  };

  const writeRecord = (progress: MaintenanceProgress, touchFn?: typeof touchBackfillTimestamp): void => {
    if (lost) throw new SessionPublicationFenceError();
    const record = createRecord(progress);
    const db = dbManager.getDb();
    runImmediateTransaction(db, () => {
      assertOwned();
      if (touchFn) touchFn(dbManager);
      db.prepare(`
        INSERT INTO extension_metadata (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(SESSION_HISTORY_RUN_KEY, JSON.stringify(record));
    });
  };

  // Claim the new generation before any history directory is touched.
  const initialRecord = createRecord({ phase: 'discovering', done: 0 });
  const initialDb = dbManager.getDb();
  runImmediateTransaction(initialDb, () => {
    if (!lease.renew()) {
      markLost();
      throw new SessionPublicationFenceError();
    }
    initialDb.prepare(`
      INSERT INTO extension_metadata (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(SESSION_HISTORY_RUN_KEY, JSON.stringify(initialRecord));
  });

  options.timers.fork(Effect.gen(function* () {
    while (!lost && !released) {
      yield* Effect.sleep(heartbeatMs);
      if (lost || released) return;
      try {
        if (!lease.renew()) markLost();
      } catch {
        // A missed beat moves the lease closer to stale; the next beat retries.
      }
    }
  }));

  return {
    generation,
    get lost() { return lost; },
    lostSignal: lostController.signal,
    assertOwned,
    writeRecord,
    release: () => {
      if (released) return;
      released = true;
      try { lease.release(); } catch { /* token-fenced best effort */ }
    },
  };
}

function emptyBulkResult(discovery?: {
  sessionsSkipped: number;
  nonSessionSkipped: number;
  expiredSkipped: number;
  errors: string[];
}): BulkIndexResult {
  const result: BulkIndexResult = {
    sessionsProcessed: 0,
    sessionsIndexed: 0,
    sessionsSkipped: discovery?.sessionsSkipped ?? 0,
    messagesIndexed: 0,
    errors: [...(discovery?.errors ?? [])],
  };
  if (discovery && discovery.nonSessionSkipped > 0) result.nonSessionSkipped = discovery.nonSessionSkipped;
  if (discovery && discovery.expiredSkipped > 0) result.expiredSkipped = discovery.expiredSkipped;
  return result;
}


function jitteredPollMs(baseMs: number, now: () => number): number {
  const jitter = Math.floor(Math.random() * Math.max(1, baseMs / 2));
  return Math.max(0, baseMs + (Math.floor(now()) % 2 === 0 ? jitter : -jitter));
}


/**
 * Run one coordinated session-history owner or follower attempt. Returns only
 * after the local lease is released (or a reused completion is observed).
 */
export async function runSessionHistory(
  dbManager: DatabaseManager,
  options: SessionHistoryRunOptions,
): Promise<SessionHistoryRunOutcome> {
  const now = options.now ?? wallTime;
  const scope = createSessionHistoryScope(dbManager, options.sessionsDir, {
    projectDir: options.projectDir,
    retentionCutoffMs: options.retentionCutoffMs,
    retentionDays: options.retentionDays,
    excludeDirs: options.excludeDirs,
  });
  const leaseStaleMs = options.leaseStaleMs ?? SESSION_HISTORY_LEASE_STALE_MS;
  const heartbeatMs = options.leaseHeartbeatMs ?? Math.max(10, Math.floor(leaseStaleMs / 3));
  const coordinator = AtomicLockCoordinator.shared(scope.lockDbPath);
  const startedAt = options.startedAt ?? now();
  let observedCompatibleActive = false;
  let lastRemote: MaintenanceProgress | null = null;

  const timers = makeTaskOwner();
  const reporter = new ProgressReporter(
    timers,
    options.onProgress,
    options.progressIntervalMs ?? SESSION_HISTORY_PROGRESS_INTERVAL_MS,
    now,
  );

  const stoppedOutcome = (): SessionHistoryRunOutcome => {
    if (options.isClosed?.()) return { status: 'closed' };
    return { status: 'paused' };
  };

  const emitPausedRemote = (): void => {
    if (!lastRemote) return;
    reporter.final({
      ...lastRemote,
      phase: 'paused',
      reason: 'cancelled',
      remote: true,
    });
  };

  try {
    for (;;) {
      if (options.isClosed?.()) {
        reporter.stop();
        return { status: 'closed' };
      }
      if (options.signal?.aborted) {
        emitPausedRemote();
        return stoppedOutcome();
      }

      const record = readStoredRun(dbManager);
      if (
        options.mode === 'incremental'
        && record
        && record.scopeFingerprint === scope.scopeFingerprint
        && record.phase === 'complete'
      ) {
        if (observedCompatibleActive || record.updatedAt >= startedAt) {
          reporter.final({
            phase: 'complete',
            done: record.done,
            ...(record.total !== undefined ? { total: record.total } : {}),
          });
          return { status: 'reused' };
        }
      }

      if (!coordinator.hasFreshOwner(scope.lockKey, leaseStaleMs)) {
        const lease = coordinator.tryAcquire(scope.lockKey, { staleMs: leaseStaleMs });
        if (lease) {
          let owner: OwnerHandle;
          try {
            owner = createOwnerHandle(dbManager, scope, coordinator, lease, { leaseStaleMs, leaseHeartbeatMs: heartbeatMs, now, timers });
          } catch (error) {
            try { lease.release(); } catch { /* best effort */ }
            throw error;
          }
          try {
            return await executeOwnedRun(dbManager, owner, scope, options, reporter);
          } finally {
            owner.release();
          }
        }
      }

      if (
        record
        && record.scopeFingerprint === scope.scopeFingerprint
        && ACTIVE_PHASES.has(record.phase)
      ) {
        observedCompatibleActive = true;
        lastRemote = {
          phase: record.phase,
          done: record.done,
          ...(record.total !== undefined ? { total: record.total } : {}),
          ...(record.reason !== undefined ? { reason: record.reason } : {}),
          remote: true,
        };
        reporter.report(lastRemote);
      }

      const delay = jitteredPollMs(options.pollIntervalMs ?? SESSION_HISTORY_POLL_MS, now);
      await runAbortable(Effect.sleep(delay), options.signal);
    }
  } catch (error) {
    if (options.isClosed?.()) {
      reporter.stop();
      return { status: 'closed' };
    }
    if (isSessionPublicationFenceError(error)) {
      reporter.final({ phase: 'idle', done: 0 });
      return { status: 'ownership-lost' };
    }
    if (options.signal?.aborted) {
      emitPausedRemote();
      return stoppedOutcome();
    }
    reporter.stop();
    throw error;
  } finally {
    await timers.close();
  }
}

async function executeOwnedRun(
  dbManager: DatabaseManager,
  owner: OwnerHandle,
  scope: SessionHistoryScope,
  options: SessionHistoryRunOptions,
  reporter: ProgressReporter,
): Promise<SessionHistoryRunOutcome> {
  const now = options.now ?? wallTime;
  const runSignal = options.signal ? AbortSignal.any([options.signal, owner.lostSignal]) : owner.lostSignal;
  let lastRecordAt = -Infinity;
  let latest: MaintenanceProgress = { phase: 'discovering', done: 0 };

  const recordProgress = (progress: MaintenanceProgress, forceRecord = false, bestEffort = true): void => {
    if (options.isClosed?.() || owner.lost) return;
    latest = sanitizeProgress(progress);
    if (forceRecord || now() - lastRecordAt >= SESSION_HISTORY_RECORD_THROTTLE_MS) {
      try {
        owner.writeRecord(latest);
        lastRecordAt = now();
      } catch (error) {
        if (isSessionPublicationFenceError(error)) throw error;
        if (!bestEffort) throw error;
      }
    }
    reporter.report(latest);
  };

  const checkActive = (): void => {
    if (owner.lost) throw new SessionPublicationFenceError();
    if (options.isClosed?.()) throw abortReason(undefined);
    if (options.signal?.aborted) throw abortReason(options.signal);
  };

  try {
    if (options.mode === 'incremental' && options.needsBackfillFn) {
      let shouldRun: boolean;
      try {
        shouldRun = options.needsBackfillFn(
          dbManager,
          options.sessionsDir,
          undefined,
          options.retentionCutoffMs ?? 0,
          options.excludeDirs,
        );
      } catch (error) {
        const progress: MaintenanceProgress = { phase: 'failed', done: 0, reason: classifyFailureReason(error) };
        try { owner.writeRecord(progress); } catch (recordError) {
          if (isSessionPublicationFenceError(recordError)) throw recordError;
        }
        reporter.final(progress);
        return { status: 'failed', error, errorKind: 'preflight' };
      }
      if (!shouldRun) {
        const progress: MaintenanceProgress = { phase: 'complete', done: 0 };
        owner.writeRecord(progress);
        reporter.final(progress);
        return { status: 'no-work' };
      }
    }

    if (options.mode === 'incremental' && options.indexSessionsFn) {
      return await executeCustomIndex(dbManager, owner, options, reporter, runSignal);
    }

    const discovery = await discoverSessionHistory(dbManager, options.sessionsDir, {
      projectDir: options.projectDir,
      activeProjectDir: options.activeProjectDir,
      excludeDirs: options.excludeDirs,
      retentionCutoffMs: options.retentionCutoffMs,
      mode: options.mode,
      signal: runSignal,
      onFileSeen: (count) => {
        recordProgress({ phase: 'discovering', done: count });
      },
    });
    checkActive();
    pruneMissingFailurePaths(dbManager, discovery.missingFailurePaths, () => owner.assertOwned());
    try {
      options.onDiscovery?.({
        sessionFiles: discovery.sessionFileCount,
        nonSessionFiles: discovery.nonSessionSkipped,
        projectCount: discovery.projectCount,
      });
    } catch {
      // UI reporting must never prevent indexing.
    }

    const periodicDue = !(options.retentionCutoffMs
      && options.retentionCutoffMs > 0
      && !discovery.retainedFiles)
      && !isBackfillCompletionFresh(dbManager, new Date(now()));
    const hasWork = discovery.candidates.length > 0
      || discovery.errors.length > 0
      || periodicDue;

    if (!hasWork && options.mode === 'incremental') {
      const progress: MaintenanceProgress = { phase: 'complete', done: 0 };
      owner.writeRecord(progress);
      reporter.final(progress);
      return { status: 'no-work' };
    }

    const total = discovery.candidates.length;
    const result = emptyBulkResult(discovery);
    let done = 0;

    const updateProgress = (): void => {
      const progress: MaintenanceProgress = {
        phase: 'indexing',
        done,
        total,
      };
      latest = sanitizeProgress(progress);
      recordProgress(progress);
    };

    recordProgress({ phase: 'indexing', done: 0, total }, true);
    const batchSize = Math.max(1, options.maxFilesPerBatch ?? 50);
    const batchYield = options.batchYield ?? yieldToEventLoop;

    for (let offset = 0; offset < discovery.candidates.length; offset += batchSize) {
      checkActive();
      const batch = discovery.candidates.slice(offset, offset + batchSize);
      await indexSessionCandidatesAsync(dbManager, batch, {
        force: options.mode === 'manual',
        retentionCutoffMs: options.retentionCutoffMs,
        signal: runSignal,
        fence: () => owner.assertOwned(),
        onEvent: (event: SessionCandidateImportEvent) => {
          applySessionCandidateImportEvent(result, event);
          done++;
          updateProgress();
        },
      });
      checkActive();
      recordProgress({ phase: 'indexing', done, total }, true);
      await batchYield();
      checkActive();
    }

    if (options.mode === 'manual') {
      if (result.errors.length > 0) {
        const progress: MaintenanceProgress = {
          phase: 'failed',
          done,
          total,
          reason: 'invalid',
        };
        owner.writeRecord(progress);
        reporter.final(progress);
        return { status: 'partial-failed', result };
      }
      const progress: MaintenanceProgress = { phase: 'complete', done, total };
      owner.writeRecord(progress);
      reporter.final(progress);
      return { status: 'complete', result };
    }

    if (result.errors.length > 0) {
      const progress: MaintenanceProgress = {
        phase: 'failed',
        done,
        total,
        reason: 'invalid',
      };
      owner.writeRecord(progress);
      reporter.final(progress);
      return { status: 'partial-failed', result };
    }

    const progress: MaintenanceProgress = { phase: 'complete', done, total };
    owner.writeRecord(progress, options.touchBackfillTimestampFn ?? touchBackfillTimestamp);
    reporter.final(progress);
    return { status: 'complete', result };
  } catch (error) {
    if (owner.lost || isSessionPublicationFenceError(error)) {
      reporter.final({ phase: 'idle', done: 0 });
      return { status: 'ownership-lost' };
    }
    if (options.isClosed?.()) {
      reporter.stop();
      return { status: 'closed' };
    }
    if (options.signal?.aborted) {
      const progress: MaintenanceProgress = {
        phase: 'paused',
        done: latest.done,
        ...(latest.total !== undefined ? { total: latest.total } : {}),
        reason: 'cancelled',
      };
      try { owner.writeRecord(progress); } catch (recordError) {
        if (owner.lost || isSessionPublicationFenceError(recordError)) {
          reporter.final({ phase: 'idle', done: 0 });
          return { status: 'ownership-lost' };
        }
      }
      reporter.final(progress);
      return { status: 'paused' };
    }
    const reason = classifyFailureReason(error);
    const progress: MaintenanceProgress = {
      phase: 'failed',
      done: latest.done,
      ...(latest.total !== undefined ? { total: latest.total } : {}),
      reason,
    };
    try { owner.writeRecord(progress); } catch (recordError) {
      if (owner.lost || isSessionPublicationFenceError(recordError)) {
        reporter.final({ phase: 'idle', done: 0 });
        return { status: 'ownership-lost' };
      }
    }
    reporter.final(progress);
    return { status: 'failed', error, errorKind: 'index' };
  }
}

async function executeCustomIndex(
  dbManager: DatabaseManager,
  owner: OwnerHandle,
  options: SessionHistoryRunOptions,
  reporter: ProgressReporter,
  signal: AbortSignal,
): Promise<SessionHistoryRunOutcome> {
  const indexSessionsFn = options.indexSessionsFn!;
  const progress: MaintenanceProgress = { phase: 'indexing', done: 0 };
  try {
    const result = await indexSessionsFn(dbManager, options.sessionsDir, {
      maxFilesToIndex: options.maxFilesPerBatch ?? 50,
      retentionCutoffMs: options.retentionCutoffMs,
      excludeDirs: options.excludeDirs,
      signal,
    });
    if (owner.lost) {
      reporter.final({ phase: 'idle', done: 0 });
      return { status: 'ownership-lost' };
    }
    if (options.isClosed?.()) {
      reporter.stop();
      return { status: 'closed' };
    }
    if (options.signal?.aborted) {
      const paused: MaintenanceProgress = { phase: 'paused', done: result.sessionsProcessed, reason: 'cancelled' };
      owner.writeRecord(paused);
      reporter.final(paused);
      return { status: 'paused' };
    }
    if (result.reachedLimit) {
      const failed: MaintenanceProgress = { phase: 'failed', done: result.sessionsProcessed, reason: 'unknown' };
      owner.writeRecord(failed);
      reporter.final(failed);
      return { status: 'partial-failed', result };
    }
    if (result.errors.length > 0) {
      const failed: MaintenanceProgress = { phase: 'failed', done: result.sessionsProcessed, reason: 'invalid' };
      owner.writeRecord(failed);
      reporter.final(failed);
      return { status: 'partial-failed', result };
    }
    const complete: MaintenanceProgress = { phase: 'complete', done: result.sessionsProcessed };
    owner.writeRecord(complete, options.touchBackfillTimestampFn ?? touchBackfillTimestamp);
    reporter.final(complete);
    return { status: 'complete', result };
  } catch (error) {
    if (owner.lost || isSessionPublicationFenceError(error)) {
      reporter.final({ phase: 'idle', done: 0 });
      return { status: 'ownership-lost' };
    }
    if (options.isClosed?.()) {
      reporter.stop();
      return { status: 'closed' };
    }
    if (options.signal?.aborted) {
      const paused: MaintenanceProgress = { phase: 'paused', done: progress.done, reason: 'cancelled' };
      try { owner.writeRecord(paused); } catch (recordError) {
        if (owner.lost || isSessionPublicationFenceError(recordError)) {
          reporter.final({ phase: 'idle', done: 0 });
          return { status: 'ownership-lost' };
        }
      }
      reporter.final(paused);
      return { status: 'paused' };
    }
    const failed: MaintenanceProgress = {
      phase: 'failed',
      done: progress.done,
      reason: classifyFailureReason(error),
    };
    try { owner.writeRecord(failed); } catch (recordError) {
      if (owner.lost || isSessionPublicationFenceError(recordError)) {
        reporter.final({ phase: 'idle', done: 0 });
        return { status: 'ownership-lost' };
      }
    }
    reporter.final(failed);
    return { status: 'failed', error, errorKind: 'index' };
  }
}
