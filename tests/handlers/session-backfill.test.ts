import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseManager } from '../../src/store/db.js';
import {
  scheduleSessionBackfill,
  closeSessionBackfill,
  waitForSessionBackfill,
  type SessionBackfillState,
} from '../../src/handlers/session-backfill.js';
import { indexAllSessions, touchBackfillTimestamp } from '../../src/store/session-indexer.js';
import {
  readActiveSessionHistoryProgress,
  readSessionHistoryProgress,
} from '../../src/store/session-history-owner.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

function writeJsonlSession(sessionsDir: string, projectDir: string, sessionId: string, text = 'Hello from backfill'): string {
  const projDir = path.join(sessionsDir, projectDir);
  fs.mkdirSync(projDir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'session', id: sessionId, timestamp: '2026-05-03T00:00:00Z', cwd: `/work/${projectDir}` }),
    JSON.stringify({
      type: 'message',
      id: `${sessionId}-m1`,
      parentId: null,
      timestamp: '2026-05-03T00:01:00Z',
      message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() },
    }),
  ];
  const file = path.join(projDir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

describe('session backfill handler', () => {
  let tmpDir: string;
  let sessionsDir: string;
  let dbManager: DatabaseManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-backfill-test-'));
    sessionsDir = path.join(tmpDir, 'sessions');
    dbManager = new DatabaseManager(path.join(tmpDir, 'memory'));
  });

  afterEach(() => {
    dbManager.close();
    rmTestDirSync(tmpDir);
  });

  function controlledTimer(): { callbacks: Array<() => void>; setTimeoutFn: (callback: () => void) => number } {
    const callbacks: Array<() => void> = [];
    return {
      callbacks,
      setTimeoutFn: (callback) => {
        callbacks.push(callback);
        return 0;
      },
    };
  }

  it('schedules backfill without indexing synchronously, then indexes unindexed sessions', async () => {
    writeJsonlSession(sessionsDir, 'project-a', 's1');
    const { callbacks, setTimeoutFn } = controlledTimer();
    const state: SessionBackfillState = { inProgress: false, promise: null };

    const scheduled = scheduleSessionBackfill(dbManager, sessionsDir, { state, setTimeoutFn });

    assert.equal(scheduled, true);
    assert.equal(callbacks.length, 1);
    assert.equal(state.inProgress, true);
    assert.equal(dbManager.getStats().sessions, 0, 'session_start should not index synchronously');

    callbacks[0]!();
    await state.promise;

    assert.equal(dbManager.getStats().sessions, 1);
    assert.equal(dbManager.getStats().messages, 1);
    assert.equal(state.inProgress, false);
    assert.equal(state.promise, null);
  });

  it('reports complete done 0 without a notification when counts match and timestamp is recent', async () => {
    writeJsonlSession(sessionsDir, 'project-a', 's1');
    indexAllSessions(dbManager, sessionsDir);
    touchBackfillTimestamp(dbManager);

    const { callbacks, setTimeoutFn } = controlledTimer();
    const progress: unknown[] = [];
    const notifications: unknown[] = [];
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const scheduled = scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      setTimeoutFn,
      onProgress: (item) => progress.push(item),
      notify: (message, level) => notifications.push({ message, level }),
    });

    assert.equal(scheduled, true);
    callbacks[0]!();
    await state.promise;

    assert.equal(state.inProgress, false);
    assert.deepEqual(notifications, []);
    assert.deepEqual(progress.at(-1), { phase: 'complete', done: 0 });
  });

  it('returns false when the pause signal is already aborted', () => {
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const controller = new AbortController();
    controller.abort();
    const scheduled = scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      signal: controller.signal,
      setTimeoutFn: () => 0,
    });
    assert.equal(scheduled, false);
    assert.equal(state.inProgress, false);
    assert.equal(state.promise, null);
  });

  it('keeps manual indexAllSessions idempotent with auto-backfill', async () => {
    writeJsonlSession(sessionsDir, 'project-a', 's1');
    const state: SessionBackfillState = { inProgress: false, promise: null };

    const scheduled = scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });
    assert.equal(scheduled, true);
    await state.promise;

    const manualResult = indexAllSessions(dbManager, sessionsDir);
    assert.equal(manualResult.sessionsProcessed, 1);
    assert.equal(manualResult.sessionsSkipped, 1);
    assert.equal(manualResult.sessionsIndexed, 0);
  });

  it('does not mark backfill complete when a custom pass reports the startup limit', async () => {
    const state: SessionBackfillState = { inProgress: false, promise: null };
    let touched = false;
    const notifications: { message: string; level: string }[] = [];
    const progress: unknown[] = [];

    const scheduled = scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      needsBackfillFn: () => true,
      indexSessionsFn: () => ({
        sessionsProcessed: 1,
        sessionsIndexed: 1,
        sessionsSkipped: 0,
        messagesIndexed: 1,
        errors: [],
        reachedLimit: true,
      }),
      touchBackfillTimestampFn: () => { touched = true; },
      notify: (message, level) => notifications.push({ message, level }),
      onProgress: (item) => progress.push(item),
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });

    assert.equal(scheduled, true);
    await state.promise;
    assert.equal(touched, false);
    assert.equal(notifications[0]!.level, 'warning');
    assert.match(notifications[0]!.message, /startup limit reached/);
    assert.equal((progress.at(-1) as { phase: string }).phase, 'failed');
  });

  it('scheduled task is best-effort and does not reject when indexing throws', async () => {
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const notifications: { message: string; level: string }[] = [];
    const progress: unknown[] = [];

    const scheduled = scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      needsBackfillFn: () => true,
      indexSessionsFn: () => {
        throw new Error('boom');
      },
      notify: (message, level) => notifications.push({ message, level }),
      onProgress: (item) => progress.push(item),
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });

    assert.equal(scheduled, true);
    await state.promise;
    assert.equal(state.inProgress, false);
    assert.match(notifications[0]!.message, /Session backfill failed: boom/);
    assert.equal(notifications[0]!.level, 'warning');
    assert.deepEqual(progress.at(-1), { phase: 'failed', done: 0, reason: 'unknown' });
  });

  it('notifies the preflight check failure without rejecting', async () => {
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const notifications: { message: string; level: string }[] = [];

    scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      needsBackfillFn: () => {
        throw new Error('check-boom');
      },
      notify: (message, level) => notifications.push({ message, level }),
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });

    await state.promise;
    assert.match(notifications[0]!.message, /Session backfill check failed: check-boom/);
    assert.equal(notifications[0]!.level, 'warning');
  });

  it('shutdown wait resolves true when an in-progress backfill completes before timeout', async () => {
    let resolveBackfill!: () => void;
    const state: SessionBackfillState = {
      inProgress: true,
      promise: new Promise<void>((resolve) => {
        resolveBackfill = resolve;
      }),
    };

    setTimeout(resolveBackfill, 5);
    const completed = await waitForSessionBackfill(100, state);

    assert.equal(completed, true);
  });

  it('shutdown wait resolves false when an in-progress backfill exceeds timeout', async () => {
    const state: SessionBackfillState = {
      inProgress: true,
      promise: new Promise<void>(() => {}),
    };

    const completed = await waitForSessionBackfill(5, state);

    assert.equal(completed, false);
  });

  it('propagates the retention cutoff to the deferred preflight', async () => {
    writeJsonlSession(sessionsDir, 'project-a', 'old');
    const oldFile = path.join(sessionsDir, 'project-a', 'old.jsonl');
    const cutoffMs = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const oldMtime = cutoffMs - 1000;
    fs.utimesSync(oldFile, new Date(oldMtime), new Date(oldMtime));

    touchBackfillTimestamp(dbManager);

    let receivedCutoff: number | undefined;
    let indexOptions: { retentionCutoffMs?: number } | undefined;
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const progress: unknown[] = [];

    const scheduled = scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      retentionCutoffMs: cutoffMs,
      onProgress: (item) => progress.push(item),
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
      needsBackfillFn: (_db, _dir, _now, cutoff) => {
        receivedCutoff = cutoff;
        return false;
      },
      indexSessionsFn: (_db, _dir, options) => {
        indexOptions = options;
        return { sessionsProcessed: 0, sessionsIndexed: 0, sessionsSkipped: 0, messagesIndexed: 0, reachedLimit: undefined, errors: [] };
      },
    });

    assert.equal(scheduled, true);
    await state.promise;
    assert.equal(receivedCutoff, cutoffMs);
    assert.equal(indexOptions, undefined);
    assert.deepEqual(progress.at(-1), { phase: 'complete', done: 0 });
  });

  it('reports one completion for a mixed already-indexed and new set without extra notices', async () => {
    writeJsonlSession(sessionsDir, 'project-a', 'warm-1');
    writeJsonlSession(sessionsDir, 'project-a', 'warm-2');
    indexAllSessions(dbManager, sessionsDir);
    writeJsonlSession(sessionsDir, 'project-a', 'pending');

    const state: SessionBackfillState = { inProgress: false, promise: null };
    const notifications: Array<{ message: string; level: string }> = [];
    scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      notify: (message, level) => notifications.push({ message, level }),
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });
    await state.promise;

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]!.level, 'info');
    assert.match(notifications[0]!.message, /1 indexed, 2 skipped, 1 messages/);
  });

  it('continues across 50-file batches until all 101 sessions are searchable', async () => {
    for (let index = 0; index < 101; index++) {
      writeJsonlSession(sessionsDir, 'project-a', `s${index}`, `message-${index}`);
    }
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const progress: Array<{ phase: string; done: number; total?: number }> = [];
    const notifications: Array<{ message: string; level: string }> = [];
    let batchYields = 0;

    const scheduled = scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      onProgress: (item) => progress.push(item as { phase: string; done: number; total?: number }),
      notify: (message, level) => notifications.push({ message, level }),
      progressIntervalMs: 0,
      batchYield: async () => {
        batchYields++;
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });

    assert.equal(scheduled, true);
    await state.promise;

    assert.equal(dbManager.getStats().sessions, 101);
    assert.equal(dbManager.getStats().messages, 101);
    assert.ok(progress.some((entry) => entry.phase === 'indexing' && entry.total === 101));
    assert.deepEqual(progress.at(-1), { phase: 'complete', done: 101, total: 101 });
    assert.ok(batchYields >= 2, 'batches yield and release the queue between passes');
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]!.level, 'info');
    assert.match(notifications[0]!.message, /101 indexed/);
    assert.ok(fs.existsSync(path.join(tmpDir, 'memory', 'sessions.db')));
  });

  it('stops at a batch boundary on close, preserves committed checkpoints, and resumes without duplicates', async () => {
    writeJsonlSession(sessionsDir, 'project-a', 'first', 'first message');
    writeJsonlSession(sessionsDir, 'project-a', 'second', 'second message');
    const firstState: SessionBackfillState = { inProgress: false, promise: null };
    const notifications: string[] = [];

    scheduleSessionBackfill(dbManager, sessionsDir, {
      state: firstState,
      progressIntervalMs: 0,
      notify: (message) => notifications.push(message),
      onProgress: (item) => {
        if (item.phase === 'indexing' && item.done === 1) closeSessionBackfill(firstState);
      },
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });

    await firstState.promise;
    assert.equal(notifications.length, 0);
    assert.equal(dbManager.getStats().sessions, 1, 'only the committed file remains after close');

    const secondState: SessionBackfillState = { inProgress: false, promise: null };
    scheduleSessionBackfill(dbManager, sessionsDir, {
      state: secondState,
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });
    await secondState.promise;

    assert.equal(dbManager.getStats().sessions, 2);
    assert.equal(dbManager.getStats().messages, 2);
    const duplicates = dbManager.getDb().prepare('SELECT COUNT(*) AS count FROM messages WHERE id = ?').get('first-m1') as { count: number };
    assert.equal(duplicates.count, 1);
  });

  it('pauses on a local signal, exposes a safe paused record, and resumes later', async () => {
    writeJsonlSession(sessionsDir, 'project-a', 'first');
    writeJsonlSession(sessionsDir, 'project-a', 'second');
    const controller = new AbortController();
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const progress: Array<{ phase: string; done: number; total?: number; reason?: string }> = [];
    const notifications: string[] = [];

    scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      signal: controller.signal,
      progressIntervalMs: 0,
      notify: (message) => notifications.push(message),
      onProgress: (item) => {
        progress.push(item as typeof progress[number]);
        if (item.phase === 'indexing' && item.done === 1) controller.abort();
      },
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });

    await state.promise;
    assert.equal(notifications.length, 0);
    assert.deepEqual(progress.at(-1), { phase: 'paused', done: 1, total: 2, reason: 'cancelled' });
    assert.equal(readSessionHistoryProgress(dbManager)?.phase, 'paused');
    assert.equal(readActiveSessionHistoryProgress(dbManager), null);

    const resumed: SessionBackfillState = { inProgress: false, promise: null };
    scheduleSessionBackfill(dbManager, sessionsDir, {
      state: resumed,
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });
    await resumed.promise;
    assert.equal(dbManager.getStats().sessions, 2);
  });

  it('surfaces a damaged file as partial failure without raw error leakage in progress', async () => {
    const damagedPath = path.join(sessionsDir, 'project-a', 'damaged.jsonl');
    fs.mkdirSync(path.dirname(damagedPath), { recursive: true });
    fs.writeFileSync(damagedPath, 'not-json-at-all\n');
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const progress: Array<{ phase: string; done: number; total?: number; reason?: string }> = [];
    const notifications: Array<{ message: string; level: string }> = [];

    scheduleSessionBackfill(dbManager, sessionsDir, {
      state,
      progressIntervalMs: 0,
      onProgress: (item) => progress.push(item as typeof progress[number]),
      notify: (message, level) => notifications.push({ message, level }),
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });

    await state.promise;
    assert.equal(progress.at(-1)?.phase, 'failed');
    assert.equal(progress.at(-1)?.reason, 'invalid');
    assert.equal(progress.some((item) => 'message' in item), false);
    assert.equal(notifications.at(-1)?.level, 'warning');
    assert.match(notifications.at(-1)!.message, /file error/);
  });

  it('prunes failure records for removed damaged files on a full-scope scan', async () => {
    const damagedPath = path.join(sessionsDir, 'project-a', 'damaged.jsonl');
    fs.mkdirSync(path.dirname(damagedPath), { recursive: true });
    fs.writeFileSync(damagedPath, 'not-json-at-all\n');

    const first: SessionBackfillState = { inProgress: false, promise: null };
    scheduleSessionBackfill(dbManager, sessionsDir, {
      state: first,
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });
    await first.promise;
    const failureRows = () => dbManager.getDb().prepare(
      "SELECT COUNT(*) AS count FROM extension_metadata WHERE key LIKE 'session-index-failure-v1:%'",
    ).get() as { count: number };
    assert.equal(failureRows().count, 1);

    fs.rmSync(damagedPath);
    const second: SessionBackfillState = { inProgress: false, promise: null };
    scheduleSessionBackfill(dbManager, sessionsDir, {
      state: second,
      setTimeoutFn: (callback) => {
        queueMicrotask(callback);
        return 0;
      },
    });
    await second.promise;
    assert.equal(failureRows().count, 0);
  });

  it('discovers 10,000 files asynchronously while a foreground heartbeat keeps ticking', { timeout: 30000 }, async () => {
    const projectDir = path.join(sessionsDir, 'project-a');
    fs.mkdirSync(projectDir, { recursive: true });
    for (let index = 0; index < 10_000; index++) {
      fs.writeFileSync(path.join(projectDir, `artifact-${index}.jsonl`), '');
    }
    let heartbeat = 0;
    const timer = setInterval(() => { heartbeat++; }, 5);
    const state: SessionBackfillState = { inProgress: false, promise: null };
    const progress: Array<{ phase: string; done: number; total?: number }> = [];
    try {
      const scheduled = scheduleSessionBackfill(dbManager, sessionsDir, {
        state,
        progressIntervalMs: 0,
        onProgress: (item) => progress.push(item as typeof progress[number]),
        setTimeoutFn: (callback) => {
          setTimeout(callback, 0);
          return 0;
        },
      });
      assert.equal(scheduled, true);
      await state.promise;
    } finally {
      clearInterval(timer);
    }
    assert.ok(heartbeat > 0, 'foreground timer must run during discovery');
    assert.equal(progress.at(-1)?.phase, 'complete');
    assert.ok(progress.some((item) => item.phase === 'discovering'));
  });
});
