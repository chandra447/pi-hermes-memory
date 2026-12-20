import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseManager, isDatabaseBusyError } from '../../src/store/db.js';
import { openSqliteDatabase, type SqliteDatabase } from '../../src/store/sqlite/index.js';
import { indexLiveSession } from '../../src/store/session-indexer.js';
import { runWithBusyRetry } from '../../src/store/session-index-retry.js';
import {
  scheduleLiveSessionIndex,
  closeLiveSessionIndex,
  type SessionLiveIndexState,
} from '../../src/handlers/session-live-index.js';
import {
  scheduleSessionBackfill,
  closeSessionBackfill,
  type SessionBackfillState,
} from '../../src/handlers/session-backfill.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

const require = createRequire(import.meta.url);

it('never starts a cancelled write and preserves the cancellation reason', async () => {
  const reason = new Error('session closed');
  let attempts = 0;
  await assert.rejects(runWithBusyRetry(() => ++attempts, [10], AbortSignal.abort(reason)),
    error => error === reason);
  assert.equal(attempts, 0);
});

describe('bounded indexing lock waits', () => {
  let dir: string;
  let dbPath: string;
  let dbFile: string;
  let db: DatabaseManager;
  let lock: SqliteDatabase | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-busy-'));
    dbPath = path.join(dir, 'db');
    dbFile = path.join(dbPath, 'sessions.db');
    db = new DatabaseManager(dbPath);
    db.setQuickCheckOnOpen(false);
    db.getDb();
  });

  afterEach(() => {
    try { lock?.exec('ROLLBACK'); } catch { /* already released */ }
    try { lock?.close(); } catch { /* ignore */ }
    lock = undefined;
    db.close();
    rmTestDirSync(dir);
  });

  it('settles both shutdown waits even if deferred timers never fire', async () => {
    const live: SessionLiveIndexState = { inProgress: false, promise: null };
    const backfill: SessionBackfillState = { inProgress: false, promise: null };
    const setTimeoutFn = () => 0;
    assert.ok(scheduleLiveSessionIndex(db, snapshot([]), { state: live, setTimeoutFn }));
    assert.ok(scheduleSessionBackfill(db, dir, { state: backfill, setTimeoutFn, needsBackfillFn: () => true }));
    const waits = Promise.all([live.promise, backfill.promise]);
    closeLiveSessionIndex(live);
    closeSessionBackfill(backfill);
    await waits;
    assert.equal(live.inProgress, false);
    assert.equal(backfill.inProgress, false);
    assert.equal(db.getStats().sessions, 0);
  });

  function lockWrites(): void {
    lock = openSqliteDatabase(dbFile, { timeout: 0 });
    lock.exec('BEGIN IMMEDIATE');
  }

  function snapshot(entries: unknown[]) {
    return {
      getHeader: () => ({ id: 'live-busy', timestamp: '2026-05-03T00:00:00Z', cwd: '/test/project' }),
      getEntries: () => entries,
    };
  }

  const entry = (id: string, text: string) => ({
    type: 'message', id, timestamp: '2026-05-03T00:01:00Z',
    message: { role: 'user', content: [{ type: 'text', text }] },
  });

  it('loads stream-json lazily rather than at module import', () => {
    const loaded = Object.keys(require.cache).some(key => key.includes(`stream-json${path.sep}`));
    assert.equal(loaded, false);
  });

  it('classifies busy/locked errors separately from corruption and closure', () => {
    const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    const locked = Object.assign(new Error('table locked'), { code: 'SQLITE_LOCKED' });
    const corrupt = Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' });
    const closed = new Error('Memory database is closed');
    assert.equal(isDatabaseBusyError(busy), true);
    assert.equal(isDatabaseBusyError(locked), true);
    assert.equal(isDatabaseBusyError(corrupt), false);
    assert.equal(isDatabaseBusyError(closed), false);
  });

  it('keeps timers responsive under a held write lock and retries after release', async () => {
    lockWrites();
    const state: SessionLiveIndexState = { inProgress: false, promise: null };
    const warnings: string[] = [];
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    // Real timers are required to prove the lock wait does not starve the event loop.
    const release = setTimeout(() => {
      lock?.exec('ROLLBACK');
      lock?.close();
      lock = undefined;
    }, 120);
    try {
      assert.equal(scheduleLiveSessionIndex(db, snapshot([entry('m1', 'after lock release')]), {
        state,
        delayMs: 0,
        setTimeoutFn: (callback) => { callback(); return 0; },
        onError: (error) => warnings.push(error instanceof Error ? error.message : String(error)),
      }), true);
      await state.promise;
    } finally {
      clearInterval(timer);
      clearTimeout(release);
    }
    assert.ok(ticks > 0, 'event-loop timer must fire during the lock wait');
    assert.deepEqual(warnings, []);
    assert.equal(db.getStats().messages, 1);
    assert.equal(db.getLastRecovery(), null);
    assert.equal(Number(db.getDb().pragma('busy_timeout', { simple: true })), 5000);
  });

  it('reports one warning after bounded retries and preserves existing rows', async () => {
    const first: SessionLiveIndexState = { inProgress: false, promise: null };
    scheduleLiveSessionIndex(db, snapshot([entry('kept', 'existing')]), {
      state: first,
      delayMs: 0,
      setTimeoutFn: (callback) => { callback(); return 0; },
    });
    await first.promise;
    assert.equal(db.getStats().messages, 1);

    lockWrites();
    const warnings: string[] = [];
    const state: SessionLiveIndexState = { inProgress: false, promise: null };
    const started = Date.now();
    scheduleLiveSessionIndex(db, snapshot([entry('kept', 'existing'), entry('new', 'blocked')]), {
      state,
      delayMs: 0,
      setTimeoutFn: (callback) => { callback(); return 0; },
      onError: (error) => warnings.push(error instanceof Error ? error.message : String(error)),
    });
    await state.promise;
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1000 && elapsed < 4000, `retry budget took ${elapsed}ms`);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /database is locked/i);
    assert.equal(db.getStats().messages, 1);
    assert.equal(db.getLastRecovery(), null);
    assert.equal(Number(db.getDb().pragma('busy_timeout', { simple: true })), 5000);
    assert.equal(state.inProgress, false);
    assert.equal(state.promise, null);
  });

  it('aborts pending retries when live indexing closes', async () => {
    lockWrites();
    const state: SessionLiveIndexState = { inProgress: false, promise: null };
    const warnings: string[] = [];
    scheduleLiveSessionIndex(db, snapshot([entry('m1', 'never indexed')]), {
      state,
      delayMs: 0,
      setTimeoutFn: (callback) => { callback(); return 0; },
      onError: (error) => warnings.push(error instanceof Error ? error.message : String(error)),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = Date.now();
    closeLiveSessionIndex(state);
    await state.promise;
    assert.ok(Date.now() - started < 500, 'close must interrupt pending retry promptly');
    assert.deepEqual(warnings, []);
    assert.equal(db.getStats().messages, 0);
    assert.equal(state.inProgress, false);
  });

  it('aborts an in-progress backfill on close and refuses new passes', async () => {
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const notifications: string[] = [];
    let aborted = false;
    const started = Promise.withResolvers<void>();
    const scheduled = scheduleSessionBackfill(db, dir, {
      state,
      needsBackfillFn: () => true,
      indexSessionsFn: (_db, _dir, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        }, { once: true });
        started.resolve();
      }),
      notify: (message) => notifications.push(message),
      setTimeoutFn: (callback) => { callback(); return 0; },
    });
    assert.equal(scheduled, true);
    await started.promise;
    closeSessionBackfill(state);
    await state.promise;
    assert.equal(aborted, true);
    assert.deepEqual(notifications, []);
    assert.equal(state.inProgress, false);
    assert.equal(state.promise, null);
    assert.equal(scheduleSessionBackfill(db, dir, {
      state,
      needsBackfillFn: () => true,
      setTimeoutFn: (callback) => { callback(); return 0; },
    }), false);
  });

  it('fails sync indexing fast under a held lock and restores the default timeout', () => {
    lockWrites();
    const started = Date.now();
    assert.throws(
      () => indexLiveSession(db, snapshot([entry('m1', 'blocked')])),
      (error: unknown) => isDatabaseBusyError(error),
    );
    assert.ok(Date.now() - started < 1000);
    assert.equal(Number(db.getDb().pragma('busy_timeout', { simple: true })), 5000);
    assert.equal(db.getLastRecovery(), null);
  });
});
