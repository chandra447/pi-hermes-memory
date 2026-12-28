import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseManager } from '../../src/store/db.js';
import { AtomicLockCoordinator } from '../../src/store/atomic-lock-coordinator.js';
import {
  SESSION_HISTORY_RUN_KEY,
  createSessionHistoryScope,
  readActiveSessionHistoryProgress,
  readSessionHistoryProgress,
  runSessionHistory,
} from '../../src/store/session-history-owner.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

function writeJsonlSession(sessionsDir: string, sessionId: string): void {
  const dir = path.join(sessionsDir, 'project-a');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), [
    JSON.stringify({ type: 'session', id: sessionId, timestamp: '2026-05-03T00:00:00Z', cwd: '/work/project-a' }),
    JSON.stringify({
      type: 'message',
      id: `${sessionId}-m1`,
      timestamp: '2026-05-03T00:01:00Z',
      message: { role: 'user', content: [{ type: 'text', text: `hello ${sessionId}` }] },
    }),
  ].join('\n'));
}

describe('session history owner coordination', () => {
  let tmpDir: string;
  let sessionsDir: string;
  let dbManager: DatabaseManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-history-owner-'));
    sessionsDir = path.join(tmpDir, 'sessions');
    dbManager = new DatabaseManager(path.join(tmpDir, 'memory'));
  });

  afterEach(() => {
    dbManager.close();
    rmTestDirSync(tmpDir);
  });

  it('publishes active progress and clears active reads after completion', async () => {
    writeJsonlSession(sessionsDir, 's1');
    let observedActive: ReturnType<typeof readActiveSessionHistoryProgress> | undefined;
    const progress: Array<{ phase: string; done: number; total?: number }> = [];

    const outcome = await runSessionHistory(dbManager, {
      sessionsDir,
      mode: 'incremental',
      progressIntervalMs: 0,
      onProgress: (item) => {
        progress.push({ phase: item.phase, done: item.done, ...(item.total !== undefined ? { total: item.total } : {}) });
        if (item.phase === 'indexing' && observedActive === undefined) {
          observedActive = readActiveSessionHistoryProgress(dbManager);
        }
      },
    });

    assert.equal(outcome.status, 'complete');
    assert.equal(observedActive, null, 'a local owner is never reported as another session');
    assert.equal(readSessionHistoryProgress(dbManager)?.phase, 'complete');
    assert.equal(readActiveSessionHistoryProgress(dbManager), null);
    const completed = readSessionHistoryProgress(dbManager);
    assert.equal(completed?.phase, 'complete');
    assert.equal(completed?.done, 1);
    assert.equal(completed?.total, 1);
    assert.deepEqual(progress.at(-1), { phase: 'complete', done: 1, total: 1 });
  });

  it('reports failed progress with only fixed reason categories and no raw errors', async () => {
    const outcome = await runSessionHistory(dbManager, {
      sessionsDir,
      mode: 'incremental',
      needsBackfillFn: () => true,
      indexSessionsFn: () => {
        throw new Error('/secret/path prompt text');
      },
      progressIntervalMs: 0,
      onProgress: () => {},
    });

    assert.equal(outcome.status, 'failed');
    const failed = readSessionHistoryProgress(dbManager);
    assert.equal(failed?.phase, 'failed');
    assert.equal(failed?.reason, 'unknown');
    assert.doesNotMatch(JSON.stringify(failed), /secret|prompt/);
    assert.equal(readActiveSessionHistoryProgress(dbManager), null);
  });

  it('validates lease ownership and freshness for active progress reads', () => {
    const scope = createSessionHistoryScope(dbManager, sessionsDir);
    const runRecord = dbManager.getDb();
    runRecord.prepare(`
      INSERT INTO extension_metadata (key, value)
      VALUES (?, ?)
    `).run(SESSION_HISTORY_RUN_KEY, JSON.stringify({
      version: 1,
      generation: 'gen-1',
      scopeFingerprint: scope.scopeFingerprint,
      phase: 'indexing',
      done: 3,
      total: 10,
      updatedAt: Date.now(),
      leaseStaleMs: 500,
      ownerTokenHash: '0'.repeat(64),
    }));
    assert.equal(readActiveSessionHistoryProgress(dbManager), null, 'no lease row means inactive');

    const coordinator = new AtomicLockCoordinator(scope.lockDbPath, {
      pid: process.ppid,
      incarnation: 'remote-owner-test',
    });
    const lease = coordinator.tryAcquire(scope.lockKey, { staleMs: 5_000 });
    assert.ok(lease);
    try {
      const tokenHash = createHash('sha256').update(lease!.token).digest('hex');
      runRecord.prepare('UPDATE extension_metadata SET value = ? WHERE key = ?').run(JSON.stringify({
        version: 1,
        generation: 'gen-2',
        scopeFingerprint: scope.scopeFingerprint,
        phase: 'indexing',
        done: 4,
        total: 10,
        updatedAt: Date.now(),
        leaseStaleMs: 500,
        ownerTokenHash: tokenHash,
      }), SESSION_HISTORY_RUN_KEY);

      const active = readActiveSessionHistoryProgress(dbManager);
      assert.deepEqual(active, { phase: 'indexing', done: 4, total: 10, remote: true });
      assert.equal(readActiveSessionHistoryProgress(dbManager, Date.now() + 1_000), null, 'stale lease is invisible');
    } finally {
      lease!.release();
    }
    assert.equal(readActiveSessionHistoryProgress(dbManager), null);
  });

  it('keeps scope fingerprints distinct for root, projection, retention policy and exclusions', () => {
    const base = createSessionHistoryScope(dbManager, sessionsDir, { excludeDirs: ['b', 'a'] });
    const same = createSessionHistoryScope(dbManager, sessionsDir, { excludeDirs: ['a', 'b', 'a'] });
    assert.equal(base.scopeFingerprint, same.scopeFingerprint);

    const otherRoot = createSessionHistoryScope(dbManager, path.join(tmpDir, 'other'), { excludeDirs: ['a', 'b'] });
    const excluded = createSessionHistoryScope(dbManager, sessionsDir, { excludeDirs: ['a'] });
    const retained = createSessionHistoryScope(dbManager, sessionsDir, { excludeDirs: ['a', 'b'], retentionDays: 30 });
    const manualRoot = createSessionHistoryScope(dbManager, sessionsDir, { excludeDirs: ['a', 'b'], projectDir: 'project-a' });
    assert.notEqual(base.scopeFingerprint, otherRoot.scopeFingerprint);
    assert.notEqual(base.scopeFingerprint, excluded.scopeFingerprint);
    assert.notEqual(base.scopeFingerprint, retained.scopeFingerprint);
    assert.notEqual(base.scopeFingerprint, manualRoot.scopeFingerprint);

    const otherProjection = new DatabaseManager(path.join(tmpDir, 'other-projection'), { userMessageCustomTypes: ['custom'] });
    try {
      const projected = createSessionHistoryScope(otherProjection, sessionsDir, { excludeDirs: ['a', 'b'] });
      assert.notEqual(base.scopeFingerprint, projected.scopeFingerprint);
    } finally {
      otherProjection.close();
    }
  });

  it('does not keep calling tryAcquire while another live lease is fresh', async (t) => {
    const scope = createSessionHistoryScope(dbManager, sessionsDir);
    const coordinator = AtomicLockCoordinator.shared(scope.lockDbPath);
    const lease = coordinator.tryAcquire(scope.lockKey, { staleMs: 60_000 });
    assert.ok(lease);
    const tryAcquire = t.mock.method(AtomicLockCoordinator.prototype, 'tryAcquire');
    const controller = new AbortController();
    try {
      const follower = runSessionHistory(dbManager, {
        sessionsDir,
        mode: 'incremental',
        signal: controller.signal,
        leaseStaleMs: 60_000,
        pollIntervalMs: 10,
        progressIntervalMs: 0,
      });
      await new Promise<void>((resolve) => { setTimeout(resolve, 40); });
      controller.abort();
      const outcome = await follower;
      assert.equal(outcome.status, 'paused');
      assert.equal(tryAcquire.mock.callCount(), 0);
    } finally {
      lease!.release();
    }
  });

  it('does not renew a fresh lease for every imported file', async (t) => {
    const files = 20;
    for (let index = 0; index < files; index++) writeJsonlSession(sessionsDir, `s${index}`);
    const renew = t.mock.method(AtomicLockCoordinator.prototype, 'renew');

    const outcome = await runSessionHistory(dbManager, { sessionsDir, mode: 'incremental', leaseStaleMs: 600_000 });

    assert.equal(outcome.status, 'complete');
    assert.equal(outcome.result?.sessionsIndexed, files);
    assert.ok(renew.mock.callCount() < files, `renewed ${renew.mock.callCount()} times for ${files} files`);
  });

  it('stops before publishing when a peer takes a lease that still looks fresh', async () => {
    for (let index = 0; index < 4; index++) writeJsonlSession(sessionsDir, `s${index}`);
    const scope = createSessionHistoryScope(dbManager, sessionsDir);
    const peer = new AtomicLockCoordinator(scope.lockDbPath, { pid: process.ppid, incarnation: 'peer' });
    let taken = false;

    const outcome = await runSessionHistory(dbManager, {
      sessionsDir,
      mode: 'incremental',
      leaseStaleMs: 600_000,
      maxFilesPerBatch: 2,
      batchYield: async () => {
        if (taken) return;
        taken = true;
        await new Promise((resolve) => { setTimeout(resolve, 5); });
        assert.ok(peer.tryAcquire(scope.lockKey, { staleMs: 1 }), 'peer takes the lease');
      },
    });

    assert.equal(outcome.status, 'ownership-lost');
    assert.equal(dbManager.getStats().sessions, 2, 'nothing is published after the takeover');
  });

  it('reports idle when custom index work loses ownership', async () => {
    const scope = createSessionHistoryScope(dbManager, sessionsDir);
    const progress: Array<{ phase: string; done: number }> = [];
    const outcome = await runSessionHistory(dbManager, {
      sessionsDir,
      mode: 'incremental',
      leaseStaleMs: 1,
      leaseHeartbeatMs: 10_000,
      progressIntervalMs: 0,
      needsBackfillFn: () => true,
      onProgress: (item) => progress.push({ phase: item.phase, done: item.done }),
      indexSessionsFn: () => {
        const waiter = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(waiter, 0, 0, 5);
        const stolen = AtomicLockCoordinator.shared(scope.lockDbPath).tryAcquire(scope.lockKey, { staleMs: 1 });
        assert.ok(stolen);
        stolen.release();
        return { sessionsProcessed: 1, sessionsIndexed: 1, sessionsSkipped: 0, messagesIndexed: 1, errors: [] };
      },
    });
    assert.equal(outcome.status, 'ownership-lost');
    assert.deepEqual(progress.at(-1), { phase: 'idle', done: 0 });
  });

  it('reports idle when a manual import loses ownership between batches', async () => {
    writeJsonlSession(sessionsDir, 's1');
    writeJsonlSession(sessionsDir, 's2');
    const scope = createSessionHistoryScope(dbManager, sessionsDir);
    const progress: Array<{ phase: string; done: number }> = [];
    const outcome = await runSessionHistory(dbManager, {
      sessionsDir,
      mode: 'manual',
      leaseStaleMs: 1,
      leaseHeartbeatMs: 10_000,
      progressIntervalMs: 0,
      maxFilesPerBatch: 1,
      onProgress: (item) => progress.push({ phase: item.phase, done: item.done }),
      batchYield: async () => {
        const waiter = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(waiter, 0, 0, 5);
        const stolen = AtomicLockCoordinator.shared(scope.lockDbPath).tryAcquire(scope.lockKey, { staleMs: 1 });
        assert.ok(stolen);
        stolen.release();
      },
    });
    assert.equal(outcome.status, 'ownership-lost');
    assert.deepEqual(progress.at(-1), { phase: 'idle', done: 0 });
  });

  it('reuses a matching completed generation without scanning again', async () => {
    writeJsonlSession(sessionsDir, 's1');
    const first = await runSessionHistory(dbManager, {
      sessionsDir,
      mode: 'incremental',
      now: () => 10_000,
    });
    assert.equal(first.status, 'complete');

    let discoveryCalls = 0;
    const progress: Array<{ phase: string; done: number; total?: number }> = [];
    const second = await runSessionHistory(dbManager, {
      sessionsDir,
      mode: 'incremental',
      startedAt: 9_000,
      now: () => 10_000,
      progressIntervalMs: 0,
      onProgress: (item) => {
        progress.push({ phase: item.phase, done: item.done, ...(item.total !== undefined ? { total: item.total } : {}) });
        if (item.phase === 'discovering') discoveryCalls++;
      },
    });
    assert.equal(second.status, 'reused');
    assert.equal(discoveryCalls, 0);
    assert.deepEqual(progress.at(-1), { phase: 'complete', done: 1, total: 1 });
  });
});
