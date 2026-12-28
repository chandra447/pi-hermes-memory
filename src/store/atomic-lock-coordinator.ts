import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { openSqliteDatabase, type SqliteDatabase as DatabaseLike } from './sqlite/index.ts';
import { enableWriteAheadLog } from './sqlite/write-ahead-log.ts';

export interface AtomicLockOptions {
  staleMs: number;
}

export interface AtomicLockLease {
  token: string;
  release: () => void;
  /**
   * Refresh the lease timestamp so a long-running-but-healthy holder is never
   * mistaken for a wedged one. Returns false once the lease has been taken
   * over, which is the holder's signal that it no longer owns the resource.
   */
  renew: () => boolean;
}

export interface AtomicLockCoordinatorOptions {
  pid?: number;
  incarnation?: string;
  probeIncarnation?: (pid: number) => string | null;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function probeProcessIncarnation(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
      const end = stat.lastIndexOf(')');
      const fields = stat.slice(end + 2).split(' ');
      return fields[19] || null;
    } catch {
      return null;
    }
  }

  if (process.platform !== 'win32') {
    const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf-8',
      timeout: 250,
    });
    return result.status === 0 ? result.stdout.trim() || null : null;
  }

  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToUniversalTime().Ticks`],
    { encoding: 'utf-8', timeout: 500 },
  );
  return result.status === 0 ? result.stdout.trim() || null : null;
}

// Deferred: probing our own incarnation spawns a helper process (powershell.exe
// costs ~1.4s on Windows) and is only needed once a lock is actually taken.
let currentProcessIncarnation: string | null | undefined;
function selfIncarnation(): string | null {
  if (currentProcessIncarnation === undefined) {
    currentProcessIncarnation = probeProcessIncarnation(process.pid);
  }
  return currentProcessIncarnation;
}

// A live process keeps its start time, so contended polls can reuse a recent
// probe instead of spawning ps/powershell inside every lock transaction. A PID
// reused within the window is still reclaimed once the cached value expires.
export const INCARNATION_PROBE_CACHE_MS = 5_000;
export function cacheIncarnationProbe(
  probe: (pid: number) => string | null,
  now: () => number = Date.now,
): (pid: number) => string | null {
  const cache = new Map<number, { value: string | null; at: number }>();
  return (pid) => {
    const time = now();
    const hit = cache.get(pid);
    if (hit && time - hit.at < INCARNATION_PROBE_CACHE_MS) return hit.value;
    const value = probe(pid);
    if (cache.size >= 256) cache.clear();
    cache.set(pid, { value, at: time });
    return value;
  };
}
const probeOtherIncarnation = cacheIncarnationProbe(probeProcessIncarnation);
const RELEASE_ATTEMPTS = 3;
// Opportunistic dead-row GC: a row must be older than the grace period before
// a dead pid makes it collectable (guards against a pid we cannot observe, and
// against racing a holder that has just inserted its row), and each coordinator
// sweeps at most once per interval so acquisition stays cheap.
const DEAD_LOCK_SWEEP_GRACE_MS = 60_000;
const DEAD_LOCK_SWEEP_INTERVAL_MS = 60_000;
const pendingReleases = new Map<string, () => void>();
const sharedCoordinators = new Map<string, AtomicLockCoordinator>();
/** Every coordinator that currently holds an open connection, shared or not. */
const openCoordinators = new Set<AtomicLockCoordinator>();
/** Live extension/session instances using the shared coordinators in this process. */
let liveSessions = 0;

export class AtomicLockCoordinator {
  /** Session disposal can race a final lease release or another SDK session. */
  static registerSession(): () => void {
    liveSessions++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--liveSessions !== 0) return;
      for (const release of [...pendingReleases.values()]) release();
      for (const coordinator of sharedCoordinators.values()) {
        coordinator.cleanupSharedWhenIdle = true;
        coordinator.maybeCloseSharedAfterSettle();
      }
    };
  }
  private readonly pid: number;
  private readonly incarnation: string | null;
  private readonly probeIncarnation: (pid: number) => string | null;
  private cachedDb: DatabaseLike | null = null;
  private lastSweepMs = 0;
  private readonly activeLeases = new Set<string>();
  private cleanupSharedWhenIdle = false;

  constructor(private readonly dbPath: string, options: AtomicLockCoordinatorOptions = {}) {
    this.pid = options.pid ?? process.pid;
    this.probeIncarnation = options.probeIncarnation
      ?? ((pid) => pid === process.pid ? selfIncarnation() : probeOtherIncarnation(pid));
    this.incarnation = options.incarnation
      ?? this.probeIncarnation(this.pid)
      ?? null;
  }

  // Concurrent first opens can collide while switching the lock database to WAL.
  // SQLite may return BUSY immediately on this upgrade despite busy_timeout.
  // Let the caller's existing cancellable acquisition loop handle contention.
  private openForElection(): DatabaseLike | null {
    try {
      return this.open();
    } catch (error) {
      if (error instanceof Error && 'code' in error &&
          (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) return null;
      throw error;
    }
  }

  /** Read-only scheduling hint. Only tryAcquire can grant ownership or reclaim a lease. */
  hasFreshOwner(key: string, staleMs: number): boolean {
    const db = this.openForElection();
    if (!db) return false;
    const row = db.prepare('SELECT pid, acquired_at FROM locks WHERE lock_key = ?').get(key) as
      { pid: number; acquired_at: number } | undefined;
    return !!row && (staleMs <= 0 || Date.now() - row.acquired_at < staleMs) && processIsAlive(row.pid);
  }

  tryAcquire(key: string, options: AtomicLockOptions): AtomicLockLease | null {
    this.retryPendingReleases(key);
    const db = this.openForElection();
    if (!db) return null;
    const token = randomUUID();
    const now = Date.now();
    this.sweepDeadLocks(db, now);
    let acquired = false;

    db.exec('BEGIN IMMEDIATE');
    try {
      const owner = db.prepare(`
          SELECT token, pid, incarnation, acquired_at
          FROM locks
          WHERE lock_key = ?
        `).get(key) as { token: string; pid: number; incarnation: string | null; acquired_at: number } | undefined;

        if (!owner) {
          db.prepare(`
            INSERT INTO locks (lock_key, token, pid, incarnation, acquired_at)
            VALUES (?, ?, ?, ?, ?)
          `).run(key, token, this.pid, this.incarnation, now);
          acquired = true;
        } else {
          const observedIncarnation = this.probeIncarnation(owner.pid);
          const alive = observedIncarnation !== null || processIsAlive(owner.pid);
          const sameIncarnation = alive
            && owner.incarnation !== null
            && observedIncarnation !== null
            && owner.incarnation === observedIncarnation;
          const unknownIncarnation = alive && (owner.incarnation === null || observedIncarnation === null);
          // A lease is reclaimable once it has been held for longer than staleMs,
          // regardless of whether the owning process is still alive — it may be
          // making no progress (blocked I/O, wedged, suspended) rather than dead.
          // This is the sole backstop for that case: liveness/incarnation checks
          // alone cannot distinguish "alive and working" from "alive and stuck".
          // staleMs <= 0 disables time-based takeover (liveness checks only).
          const stale = options.staleMs > 0 && now - owner.acquired_at >= options.staleMs;
          if (stale || (!sameIncarnation && !unknownIncarnation)) {
            db.prepare(`
              UPDATE locks
              SET token = ?, pid = ?, incarnation = ?, acquired_at = ?
              WHERE lock_key = ? AND token = ?
            `).run(token, this.pid, this.incarnation, now, key, owner.token);
            acquired = true;
          }
        }

        db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction is still open on a connection we are about to hand
        // to the next caller, whose BEGIN IMMEDIATE would then fail forever.
        // Drop the handle so open() rebuilds it.
        this.discardCachedDb();
      }
      throw error;
    }

    if (!acquired) return null;
    this.activeLeases.add(this.pendingReleaseKey(key, token));
    return {
      token,
      release: () => this.release(key, token),
      renew: () => this.renew(key, token),
    };
  }

  /**
   * Fencing check for destructive operations that lack their own independent
   * compare-and-swap (e.g. a plain fs.renameSync with no content/inode
   * verification). A lease can be legitimately stolen from a stale-but-alive
   * holder (see tryAcquire); a holder resuming after being stuck must verify
   * it is still the current owner immediately before publishing, or abort.
   * This narrows — it cannot fully close — the check-then-act race, since
   * synchronous work between this call and the actual write is not atomic
   * with it.
   */
  isCurrentOwner(key: string, token: string, staleMs?: number): boolean {
    const db = this.open();
    const row = db.prepare('SELECT token, acquired_at FROM locks WHERE lock_key = ?').get(key) as
      { token: string; acquired_at: number } | undefined;
    if (row?.token !== token) return false;
    if (staleMs !== undefined && Date.now() - row.acquired_at >= staleMs) return false;
    return true;
  }

  /**
   * Extend a held lease. A holder whose work legitimately outlives staleMs
   * (a consolidation child can run for minutes) must beat periodically or a
   * peer will reclaim the lease out from under it. Beating also lets staleMs
   * stay short, so a holder that stops making progress is reclaimed in
   * seconds instead of after its worst-case runtime.
   *
   * Token-fenced: a lease that has already been taken over renews nothing and
   * returns false.
   */
  renew(key: string, token: string): boolean {
    const db = this.open();
    db.exec('BEGIN IMMEDIATE');
    try {
      const owner = db.prepare('SELECT token FROM locks WHERE lock_key = ?').get(key) as { token: string } | undefined;
      const owned = owner?.token === token;
      if (owned) {
        db.prepare('UPDATE locks SET acquired_at = ? WHERE lock_key = ? AND token = ?').run(Date.now(), key, token);
      }
      db.exec('COMMIT');
      return owned;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        this.discardCachedDb();
      }
      throw error;
    }
  }

  release(key: string, token: string): void {
    const pendingKey = this.pendingReleaseKey(key, token);
    for (let attempt = 0; attempt < RELEASE_ATTEMPTS; attempt++) {
      try {
        this.deleteOwnedLock(key, token);
        pendingReleases.delete(pendingKey);
        this.activeLeases.delete(pendingKey);
        this.maybeCloseSharedAfterSettle();
        return;
      } catch {
      }
    }
    // Keep the lease active until the retry succeeds.
    pendingReleases.set(pendingKey, () => this.release(key, token));
  }

  private maybeCloseSharedAfterSettle(): void {
    if (!this.cleanupSharedWhenIdle || liveSessions > 0 || this.activeLeases.size > 0) return;
    this.cleanupSharedWhenIdle = false;
    this.discardCachedDb();
    const key = path.resolve(this.dbPath);
    if (sharedCoordinators.get(key) === this) sharedCoordinators.delete(key);
  }

  private deleteOwnedLock(key: string, token: string): void {
    const db = this.open();
    db.prepare('DELETE FROM locks WHERE lock_key = ? AND token = ?').run(key, token);
  }

  /**
   * Delete rows whose holder process is gone.
   *
   * Without this, a row is only ever reclaimed by a peer that asks for the
   * same lock key again. A key belonging to an identity that never returns
   * (a deleted project, a one-shot `pi -p` run) leaks its row forever, and a
   * much later session using that identity pays a spurious wait.
   *
   * A dead process can never release or renew its lease, so deleting its row
   * is always safe. Probing happens outside any transaction and the DELETE is
   * fenced on (token, acquired_at) so a row re-taken in between is left alone.
   */
  private sweepDeadLocks(db: DatabaseLike, now: number): void {
    if (now - this.lastSweepMs < DEAD_LOCK_SWEEP_INTERVAL_MS) return;
    this.lastSweepMs = now;
    try {
      const rows = db
        .prepare('SELECT lock_key, token, pid, acquired_at FROM locks WHERE acquired_at <= ?')
        .all(now - DEAD_LOCK_SWEEP_GRACE_MS) as Array<{
          lock_key: string;
          token: string;
          pid: number;
          acquired_at: number;
        }>;
      const dead = rows.filter((row) => this.holderIsGone(row.pid));
      if (dead.length === 0) return;
      const remove = db.prepare('DELETE FROM locks WHERE lock_key = ? AND token = ? AND acquired_at = ?');
      for (const row of dead) {
        remove.run(row.lock_key, row.token, row.acquired_at);
      }
    } catch {
      // GC is best-effort — never fail an acquisition because of it.
    }
  }

  /** Same liveness test tryAcquire steals on, cheapest check first. */
  private holderIsGone(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    if (pid === this.pid) return false;
    if (processIsAlive(pid)) return false;
    return this.probeIncarnation(pid) === null;
  }

  private retryPendingReleases(key: string): void {
    const prefix = `${path.resolve(this.dbPath)}\0${key}\0`;
    for (const [pendingKey, release] of [...pendingReleases.entries()]) {
      if (pendingKey.startsWith(prefix)) release();
    }
  }

  private pendingReleaseKey(key: string, token: string): string {
    return `${path.resolve(this.dbPath)}\0${key}\0${token}`;
  }

  private discardCachedDb(): void {
    const db = this.cachedDb;
    this.cachedDb = null;
    openCoordinators.delete(this);
    if (db) {
      try { db.close(); } catch {}
    }
  }

  private open(): DatabaseLike {
    if (this.cachedDb) return this.cachedDb;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const existed = fs.existsSync(this.dbPath);
    const db = openSqliteDatabase(this.dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      enableWriteAheadLog(db);
      db.exec(`
        CREATE TABLE IF NOT EXISTS locks (
          lock_key TEXT PRIMARY KEY,
          token TEXT NOT NULL,
          pid INTEGER NOT NULL,
          incarnation TEXT,
          acquired_at INTEGER NOT NULL
        );
      `);
      const columns = db.prepare('PRAGMA table_info(locks)').all() as Array<{ name: string }>;
      if (!columns.some(({ name }) => name === 'incarnation')) {
        try {
          db.exec('ALTER TABLE locks ADD COLUMN incarnation TEXT');
        } catch (error) {
          const refreshed = db.prepare('PRAGMA table_info(locks)').all() as Array<{ name: string }>;
          if (!refreshed.some(({ name }) => name === 'incarnation')) throw error;
        }
      }
      if (!existed) fs.chmodSync(this.dbPath, 0o600);
      this.cachedDb = db;
      openCoordinators.add(this);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /**
   * Process-wide coordinator for `dbPath`.
   *
   * Each instance now pins its SQLite connection for its own lifetime, so a
   * caller that constructs a fresh coordinator per operation would leak one
   * open WAL connection per call. Every default-options caller must share.
   * The option-carrying constructor stays public for tests, which pass a
   * synthetic pid/incarnation that a dbPath-keyed cache would silently ignore.
   */
  static shared(dbPath: string): AtomicLockCoordinator {
    const key = path.resolve(dbPath);
    let coordinator = sharedCoordinators.get(key);
    if (!coordinator) {
      coordinator = new AtomicLockCoordinator(dbPath);
      sharedCoordinators.set(key, coordinator);
    }
    return coordinator;
  }

  /**
   * Close every coordinator connection this process holds open.
   *
   * Windows refuses to delete a directory while any file inside it is still
   * open, so anything that removes a store directory (tests, maintenance
   * tooling) has to drop the pinned connections first — including the ones
   * created directly via `new AtomicLockCoordinator(...)`, which the shared
   * registry does not know about. Later calls open fresh connections, so
   * callers do not need to re-register anything.
   */
  static closeHandles(): void {
    for (const coordinator of [...openCoordinators]) coordinator.discardCachedDb();
    openCoordinators.clear();
    sharedCoordinators.clear();
  }
}
