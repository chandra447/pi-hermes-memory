import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openSqliteDatabase } from '#sqlite';
import { AtomicLockCoordinator } from '../../src/store/atomic-lock-coordinator.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

function cachedDb(coordinator: AtomicLockCoordinator): unknown {
  return (coordinator as unknown as { cachedDb: unknown }).cachedDb;
}

describe('AtomicLockCoordinator session lifetime', () => {
  it('keeps shared handles open until the last of two sessions releases', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-sessions-'));
    const dbPath = path.join(tmpDir, 'locks.sqlite');
    const releaseFirst = AtomicLockCoordinator.registerSession();
    const releaseSecond = AtomicLockCoordinator.registerSession();

    try {
      const shared = AtomicLockCoordinator.shared(dbPath);
      const lease = shared.tryAcquire('shared', { staleMs: 0 });
      assert.ok(lease);
      lease.release();
      assert.ok(cachedDb(shared));

      releaseFirst();
      assert.strictEqual(AtomicLockCoordinator.shared(dbPath), shared);
      assert.ok(cachedDb(shared), 'another live session keeps the shared handle open');

      const secondLease = shared.tryAcquire('shared', { staleMs: 0 });
      assert.ok(secondLease);
      secondLease.release();

      releaseSecond();
      assert.strictEqual(cachedDb(shared), null, 'last live session closes the idle shared handle');
      assert.notStrictEqual(AtomicLockCoordinator.shared(dbPath), shared);
    } finally {
      releaseFirst();
      releaseSecond();
      rmTestDirSync(tmpDir);
    }
  });

  it('does not disrupt an active lease when the last session releases', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-active-lease-'));
    const dbPath = path.join(tmpDir, 'locks.sqlite');
    const releaseSession = AtomicLockCoordinator.registerSession();

    try {
      const shared = AtomicLockCoordinator.shared(dbPath);
      const lease = shared.tryAcquire('active', { staleMs: 0 });
      assert.ok(lease);
      assert.ok(cachedDb(shared));

      releaseSession();
      assert.strictEqual(AtomicLockCoordinator.shared(dbPath), shared);
      assert.ok(cachedDb(shared), 'active lease keeps its shared handle open');
      assert.strictEqual(lease.renew(), true, 'active lease remains usable');

      lease.release();
      assert.strictEqual(cachedDb(shared), null, 'handle closes once the active lease settles');
      assert.notStrictEqual(AtomicLockCoordinator.shared(dbPath), shared);

      const verifyDb = openSqliteDatabase(dbPath);
      try {
        const row = verifyDb.prepare('SELECT token FROM locks WHERE lock_key = ?').get('active');
        assert.strictEqual(row, undefined);
      } finally {
        verifyDb.close();
      }
    } finally {
      releaseSession();
      rmTestDirSync(tmpDir);
    }
  });

  it('retries pending releases before closing idle shared handles on last session release', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-pending-release-'));
    const dbPath = path.join(tmpDir, 'locks.sqlite');
    const prototype = AtomicLockCoordinator.prototype as unknown as {
      deleteOwnedLock(key: string, token: string): void;
    };
    const originalDeleteOwnedLock = prototype.deleteOwnedLock;
    let deleteAttempts = 0;
    prototype.deleteOwnedLock = function (key: string, token: string): void {
      deleteAttempts++;
      if (deleteAttempts <= 3) throw new Error('injected release failure');
      return originalDeleteOwnedLock.call(this, key, token);
    };
    const releaseSession = AtomicLockCoordinator.registerSession();

    try {
      const shared = AtomicLockCoordinator.shared(dbPath);
      const lease = shared.tryAcquire('pending', { staleMs: 0 });
      assert.ok(lease);
      lease.release();
      assert.strictEqual(deleteAttempts, 3);
      assert.ok(cachedDb(shared), 'pending retry keeps the shared handle open');

      releaseSession();
      assert.strictEqual(deleteAttempts, 4, 'last session release retries the pending release');
      assert.strictEqual(cachedDb(shared), null);

      const verifyDb = openSqliteDatabase(dbPath);
      try {
        const row = verifyDb.prepare('SELECT token FROM locks WHERE lock_key = ?').get('pending');
        assert.strictEqual(row, undefined, 'retried release removed the lock row');
      } finally {
        verifyDb.close();
      }
    } finally {
      prototype.deleteOwnedLock = originalDeleteOwnedLock;
      releaseSession();
      rmTestDirSync(tmpDir);
    }
  });

  it('keeps an idle shared handle open when a pending release still fails', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-pending-still-failing-'));
    const dbPath = path.join(tmpDir, 'locks.sqlite');
    const prototype = AtomicLockCoordinator.prototype as unknown as {
      deleteOwnedLock(key: string, token: string): void;
    };
    const originalDeleteOwnedLock = prototype.deleteOwnedLock;
    let deleteAttempts = 0;
    prototype.deleteOwnedLock = function (): void {
      deleteAttempts++;
      throw new Error('injected release failure');
    };
    const releaseSession = AtomicLockCoordinator.registerSession();

    try {
      const shared = AtomicLockCoordinator.shared(dbPath);
      const lease = shared.tryAcquire('still-pending', { staleMs: 0 });
      assert.ok(lease);
      lease.release();
      assert.strictEqual(deleteAttempts, 3);

      releaseSession();
      assert.strictEqual(deleteAttempts, 6, 'pending release is retried once on shutdown');
      assert.strictEqual(AtomicLockCoordinator.shared(dbPath), shared);
      assert.ok(cachedDb(shared), 'unresolved pending release keeps the handle open');

      prototype.deleteOwnedLock = originalDeleteOwnedLock;
      shared.release('still-pending', lease.token);
      assert.strictEqual(cachedDb(shared), null, 'pending release settles and closes the idle handle');
    } finally {
      prototype.deleteOwnedLock = originalDeleteOwnedLock;
      releaseSession();
      rmTestDirSync(tmpDir);
    }
  });

  it('keeps closeHandles as unconditional process-wide cleanup', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-lock-close-handles-'));
    const dbPath = path.join(tmpDir, 'locks.sqlite');
    const releaseSession = AtomicLockCoordinator.registerSession();

    try {
      const shared = AtomicLockCoordinator.shared(dbPath);
      const lease = shared.tryAcquire('held', { staleMs: 0 });
      assert.ok(lease);
      assert.ok(cachedDb(shared));

      AtomicLockCoordinator.closeHandles();
      assert.strictEqual(cachedDb(shared), null, 'test cleanup closes even an active shared handle');

      const next = AtomicLockCoordinator.shared(dbPath);
      assert.notStrictEqual(next, shared);
      const nextLease = next.tryAcquire('other', { staleMs: 0 });
      assert.ok(nextLease);
      nextLease.release();
      lease.release();
    } finally {
      releaseSession();
      rmTestDirSync(tmpDir);
    }
  });
});
