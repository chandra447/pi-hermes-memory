import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openSqliteDatabase } from '#sqlite';
import { AtomicLockCoordinator, cacheIncarnationProbe, INCARNATION_PROBE_CACHE_MS } from '../../src/store/atomic-lock-coordinator.js';
import { rmTestDirSync } from "../helpers/cleanup.js";

describe('AtomicLockCoordinator', () => {
  const testRuntimeExecutable = process.versions.bun ? 'node' : process.execPath;
  it('reuses a recent incarnation probe per PID and probes again after it expires', () => {
    let time = 1_000;
    const probed: number[] = [];
    const probe = cacheIncarnationProbe((pid) => { probed.push(pid); return `start-${probed.length}`; }, () => time);
    assert.equal(probe(41), 'start-1');
    time += INCARNATION_PROBE_CACHE_MS - 1;
    assert.equal(probe(41), 'start-1');
    assert.equal(probe(42), 'start-2');
    time += 1;
    assert.equal(probe(41), 'start-3');
    assert.deepEqual(probed, [41, 42, 41]);
  });

  it('checks fresh, expired and released leases without a synchronous process probe', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-peek-'));
    const file = path.join(dir, 'locks.sqlite');
    const coordinator = new AtomicLockCoordinator(file, {
      incarnation: 'self',
      probeIncarnation() { throw new Error('poll must not launch a subprocess'); },
    });
    try {
      assert.equal(coordinator.hasFreshOwner('import', 10000), false);
      const lease = coordinator.tryAcquire('import', { staleMs: 10000 });
      assert.ok(lease);
      assert.equal(coordinator.hasFreshOwner('import', 10000), true);
      const db = openSqliteDatabase(file);
      try {
        db.prepare('UPDATE locks SET acquired_at = 0 WHERE lock_key = ?').run('import');
        assert.equal(coordinator.hasFreshOwner('import', 10000), false);
      } finally { db.close(); }
      lease.release();
      assert.equal(coordinator.hasFreshOwner('import', 10000), false);
    } finally {
      AtomicLockCoordinator.closeHandles();
      rmTestDirSync(dir);
    }
  });

  it('cannot release a successor with a stale ownership token', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-test-'));
    const dbPath = path.join(tmpDir, 'locks.sqlite');
    const moduleUrl = new URL('../../src/store/atomic-lock-coordinator.ts', import.meta.url).href;
    const child = spawnSync(testRuntimeExecutable, [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { AtomicLockCoordinator } from ${JSON.stringify(moduleUrl)};
       const coordinator = new AtomicLockCoordinator(process.argv[1]);
       const lease = coordinator.tryAcquire('shared-target', { staleMs: 60_000 });
       if (!lease) process.exit(2);
       process.stdout.write(lease.token);`,
      dbPath,
    ], { encoding: 'utf-8' });

    try {
      assert.strictEqual(child.status, 0, child.stderr);
      const coordinator = new AtomicLockCoordinator(dbPath);
      const successor = coordinator.tryAcquire('shared-target', { staleMs: 60_000 });
      assert.ok(successor, 'dead owner should be replaced atomically');

      coordinator.release('shared-target', child.stdout);

      assert.strictEqual(
        coordinator.tryAcquire('shared-target', { staleMs: 0 }),
        null,
        'stale release must not delete the successor',
      );
      successor.release();
      assert.ok(coordinator.tryAcquire('shared-target', { staleMs: 0 }));
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('keeps live owners and distinct keys independent', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-test-'));
    try {
      const coordinator = new AtomicLockCoordinator(path.join(tmpDir, 'locks.sqlite'));
      const first = coordinator.tryAcquire('first', { staleMs: 0 });
      assert.ok(first);
      assert.strictEqual(coordinator.tryAcquire('first', { staleMs: 0 }), null);
      assert.ok(coordinator.tryAcquire('second', { staleMs: 0 }));
      first.release();
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('takes over a reused PID without taking over the original incarnation', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-test-'));
    try {
      const dbPath = path.join(tmpDir, 'locks.sqlite');
      let observedIncarnation = 'owner-start';
      const owner = new AtomicLockCoordinator(dbPath, {
        pid: 4242,
        incarnation: 'owner-start',
        probeIncarnation: () => observedIncarnation,
      });
      assert.ok(owner.tryAcquire('shared', { staleMs: 0 }));

      const contender = new AtomicLockCoordinator(dbPath, {
        pid: 4242,
        incarnation: 'successor-start',
        probeIncarnation: () => observedIncarnation,
      });
      assert.strictEqual(contender.tryAcquire('shared', { staleMs: 0 }), null);

      observedIncarnation = 'successor-start';
      assert.ok(contender.tryAcquire('shared', { staleMs: 0 }));
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('keeps a live owner when either incarnation probe is unavailable', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-test-'));
    try {
      const dbPath = path.join(tmpDir, 'locks.sqlite');
      const owner = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        probeIncarnation: () => null,
      });
      const lease = owner.tryAcquire('shared', { staleMs: 0 });
      assert.ok(lease);

      const contender = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        incarnation: 'known-later',
        probeIncarnation: () => 'known-later',
      });
      assert.strictEqual(contender.tryAcquire('shared', { staleMs: 0 }), null);

      lease.release();
      assert.ok(contender.tryAcquire('shared', { staleMs: 0 }));
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('reclaims an alive unknown-incarnation owner after staleMs elapses', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-test-'));
    try {
      const dbPath = path.join(tmpDir, 'locks.sqlite');
      const owner = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        probeIncarnation: () => null,
      });
      const lease = owner.tryAcquire('shared', { staleMs: 60_000 });
      assert.ok(lease);

      const staleMs = 50;
      const lockDb = openSqliteDatabase(dbPath);
      try {
        lockDb.prepare('UPDATE locks SET acquired_at = ? WHERE lock_key = ?').run(Date.now() - staleMs - 10, 'shared');
      } finally {
        lockDb.close();
      }

      const contender = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        incarnation: 'known-later',
        probeIncarnation: () => 'known-later',
      });
      const stolen = contender.tryAcquire('shared', { staleMs });
      assert.ok(stolen);
      stolen.release();
      lease.release();
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('does not reclaim a live unknown-incarnation owner when staleMs is disabled', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-test-'));
    try {
      const dbPath = path.join(tmpDir, 'locks.sqlite');
      const owner = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        probeIncarnation: () => null,
      });
      const lease = owner.tryAcquire('shared', { staleMs: 60_000 });
      assert.ok(lease);

      const contender = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        incarnation: 'known-later',
        probeIncarnation: () => 'known-later',
      });
      assert.strictEqual(contender.tryAcquire('shared', { staleMs: 0 }), null);

      lease.release();
      assert.ok(contender.tryAcquire('shared', { staleMs: 0 }));
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('fences stale original tokens after a staleMs takeover', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-test-'));
    try {
      const dbPath = path.join(tmpDir, 'locks.sqlite');
      const owner = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        probeIncarnation: () => null,
      });
      const original = owner.tryAcquire('shared', { staleMs: 60_000 });
      assert.ok(original);
      const originalToken = original.token;

      const staleMs = 50;
      const lockDb = openSqliteDatabase(dbPath);
      try {
        lockDb.prepare('UPDATE locks SET acquired_at = ? WHERE lock_key = ?').run(Date.now() - staleMs - 10, 'shared');
      } finally {
        lockDb.close();
      }

      const contender = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        incarnation: 'successor',
        probeIncarnation: () => 'successor',
      });
      const successor = contender.tryAcquire('shared', { staleMs });
      assert.ok(successor);

      assert.strictEqual(owner.isCurrentOwner('shared', originalToken), false);
      assert.strictEqual(contender.isCurrentOwner('shared', successor.token), true);

      successor.release();
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('retries a failed owner release before the next same-process acquisition', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-test-'));
    const prototype = AtomicLockCoordinator.prototype as any;
    const originalDeleteOwnedLock = prototype.deleteOwnedLock;
    let deleteAttempts = 0;
    prototype.deleteOwnedLock = function (key: string, token: string): void {
      deleteAttempts++;
      if (deleteAttempts <= 3) throw new Error('injected release failure');
      return originalDeleteOwnedLock.call(this, key, token);
    };

    try {
      const coordinator = new AtomicLockCoordinator(path.join(tmpDir, 'locks.sqlite'));
      const first = coordinator.tryAcquire('shared', { staleMs: 60_000 });
      assert.ok(first);
      assert.doesNotThrow(() => first.release());

      const second = coordinator.tryAcquire('shared', { staleMs: 60_000 });
      assert.ok(second);
      assert.equal(deleteAttempts, 4);
      second.release();
    } finally {
      prototype.deleteOwnedLock = originalDeleteOwnedLock;
      rmTestDirSync(tmpDir);
    }
  });

  it('recovers when a failed COMMIT leaves the cached connection mid-transaction', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-poison-'));
    const dbPath = path.join(tmpDir, 'locks.sqlite');
    const coordinator = new AtomicLockCoordinator(dbPath);

    try {
      // Prime the cached connection, then break COMMIT *and* ROLLBACK on it so
      // the transaction opened by tryAcquire stays open. Before the cached
      // handle was discarded on ROLLBACK failure, the next BEGIN IMMEDIATE hit
      // "cannot start a transaction within a transaction" for the rest of the
      // process lifetime.
      coordinator.tryAcquire('warmup', { staleMs: 60_000 })?.release();

      const db = (coordinator as unknown as { cachedDb: { exec: (sql: string) => void } }).cachedDb;
      const originalExec = db.exec.bind(db);
      db.exec = (sql: string) => {
        if (sql === 'COMMIT' || sql === 'ROLLBACK') throw new Error(`forced ${sql} failure`);
        return originalExec(sql);
      };

      assert.throws(() => coordinator.tryAcquire('poisoned', { staleMs: 60_000 }), /forced COMMIT failure/);

      const recovered = coordinator.tryAcquire('poisoned', { staleMs: 60_000 });
      assert.ok(recovered, 'coordinator must reopen after a failed rollback');
      recovered.release();
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('reuses one coordinator per database path so connections are not leaked', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-shared-'));
    try {
      const dbPath = path.join(tmpDir, 'locks.sqlite');
      const first = AtomicLockCoordinator.shared(dbPath);

      assert.strictEqual(AtomicLockCoordinator.shared(dbPath), first);
      assert.strictEqual(AtomicLockCoordinator.shared(path.join(tmpDir, '.', 'locks.sqlite')), first);
      assert.notStrictEqual(AtomicLockCoordinator.shared(path.join(tmpDir, 'other.sqlite')), first);
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('keeps a beating holder out of reach of a stale takeover', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-renew-'));
    try {
      const dbPath = path.join(tmpDir, 'locks.sqlite');
      const owner = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        probeIncarnation: () => null,
      });
      const lease = owner.tryAcquire('shared', { staleMs: 60_000 });
      assert.ok(lease);

      // Age the lease well past the contender's stale window. Without a beat
      // this is exactly the state 'reclaims an alive unknown-incarnation owner
      // after staleMs elapses' proves is stealable.
      const lockDb = openSqliteDatabase(dbPath);
      try {
        lockDb.prepare('UPDATE locks SET acquired_at = ? WHERE lock_key = ?').run(Date.now() - 10_000, 'shared');
      } finally {
        lockDb.close();
      }

      assert.strictEqual(lease.renew(), true);

      const contender = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        incarnation: 'known-later',
        probeIncarnation: () => 'known-later',
      });
      assert.strictEqual(contender.tryAcquire('shared', { staleMs: 5_000 }), null);
      lease.release();
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('refuses to renew a lease that was already taken over', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-renew-fence-'));
    try {
      const dbPath = path.join(tmpDir, 'locks.sqlite');
      const owner = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        probeIncarnation: () => null,
      });
      const original = owner.tryAcquire('shared', { staleMs: 60_000 });
      assert.ok(original);

      const lockDb = openSqliteDatabase(dbPath);
      try {
        lockDb.prepare('UPDATE locks SET acquired_at = ? WHERE lock_key = ?').run(Date.now() - 10_000, 'shared');
      } finally {
        lockDb.close();
      }

      const contender = new AtomicLockCoordinator(dbPath, {
        pid: process.pid,
        incarnation: 'known-later',
        probeIncarnation: () => 'known-later',
      });
      const successor = contender.tryAcquire('shared', { staleMs: 50 });
      assert.ok(successor);

      assert.strictEqual(original.renew(), false, 'a stolen lease must not resurrect itself');
      assert.strictEqual(successor.renew(), true);
      successor.release();
    } finally {
      rmTestDirSync(tmpDir);
    }
  });

  it('collects lock rows whose holder process is gone', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-sweep-'));
    try {
      const dbPath = path.join(tmpDir, 'locks.sqlite');
      new AtomicLockCoordinator(dbPath).tryAcquire('schema-init', { staleMs: 0 })!.release();

      const lockDb = openSqliteDatabase(dbPath);
      try {
        const insert = lockDb.prepare(
          'INSERT INTO locks (lock_key, token, pid, incarnation, acquired_at) VALUES (?, ?, ?, NULL, ?)',
        );
        insert.run('abandoned', 'dead-owner', 999_999, Date.now() - 120_000);
        insert.run('just-taken', 'dead-owner-2', 999_999, Date.now());
        insert.run('ours', 'live-owner', process.pid, Date.now() - 120_000);
      } finally {
        lockDb.close();
      }

      // The sweep piggybacks on the next acquisition, for any key.
      new AtomicLockCoordinator(dbPath).tryAcquire('unrelated', { staleMs: 0 })!.release();

      const verifyDb = openSqliteDatabase(dbPath);
      try {
        const keys = (verifyDb.prepare('SELECT lock_key FROM locks ORDER BY lock_key').all() as Array<{ lock_key: string }>)
          .map((row) => row.lock_key);
        assert.deepStrictEqual(keys, ['just-taken', 'ours'], 'only dead rows past the grace period are collected');
      } finally {
        verifyDb.close();
      }
    } finally {
      rmTestDirSync(tmpDir);
    }
  });
});
