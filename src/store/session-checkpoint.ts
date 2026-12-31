import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { DatabaseManager } from './db.ts';

/**
 * Per-file indexing cursor and damaged-file failure records.
 *
 * Cursor/fingerprint design adapted from contributor branch `contrib228`
 * (JY Zhao), expanded with ctime, projection key and failure containment.
 */

export const SESSION_CHECKPOINT_PREFIX = 'session-index-v1:';
export const SESSION_FAILURE_PREFIX = 'session-index-failure-v1:';
const CHECKPOINT_VERSION = 1;
const SAMPLE_BYTES = 4096;

export interface SessionCheckpointHeader {
  id: string;
  project: string;
  cwd: string;
  startedAt: string;
}

export interface SessionCheckpoint {
  version: 1;
  offset: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
  projection: string;
  fingerprint: string;
  header: SessionCheckpointHeader;
}

export interface SessionFailureRecord {
  size: number;
  mtimeMs: number;
}

export interface SessionFileStat {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
}

export function checkpointKey(filePath: string): string {
  return `${SESSION_CHECKPOINT_PREFIX}${filePath}`;
}

export function failureKey(filePath: string): string {
  return `${SESSION_FAILURE_PREFIX}${filePath}`;
}

export function statSessionFile(filePath: string): SessionFileStat {
  const stat = fs.statSync(filePath);
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    dev: stat.dev,
  };
}

/** Bounded prefix fingerprint: head, midpoint and tail samples (4 KiB each). */
export function fingerprintFile(filePath: string, offset: number): string {
  const hash = createHash('sha256');
  if (offset <= 0) return hash.digest('hex');
  const length = Math.min(SAMPLE_BYTES, offset);
  const buffer = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    const middle = Math.max(0, Math.floor(offset / 2) - Math.floor(length / 2));
    const positions = [0, middle, Math.max(0, offset - length)];
    for (const position of positions) {
      const read = fs.readSync(fd, buffer, 0, length, position);
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function parseJsonMetadata<T>(dbManager: DatabaseManager, key: string): T | undefined {
  const row = dbManager.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return undefined;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return undefined;
  }
}

export function readCheckpoint(dbManager: DatabaseManager, filePath: string): SessionCheckpoint | undefined {
  const value = parseJsonMetadata<SessionCheckpoint>(dbManager, checkpointKey(filePath));
  if (!value || typeof value !== 'object') return undefined;
  return value;
}

export function readFailureRecord(dbManager: DatabaseManager, filePath: string): SessionFailureRecord | undefined {
  const value = parseJsonMetadata<SessionFailureRecord>(dbManager, failureKey(filePath));
  if (!value || typeof value !== 'object') return undefined;
  if (typeof value.size !== 'number' || typeof value.mtimeMs !== 'number') return undefined;
  return value;
}

export function writeCheckpoint(dbManager: DatabaseManager, filePath: string, checkpoint: SessionCheckpoint): void {
  dbManager.getDb().prepare(`
    INSERT INTO extension_metadata (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(checkpointKey(filePath), JSON.stringify(checkpoint));
}

export function deleteCheckpoint(dbManager: DatabaseManager, filePath: string): void {
  dbManager.getDb().prepare('DELETE FROM extension_metadata WHERE key = ?').run(checkpointKey(filePath));
}

export function writeFailureRecord(dbManager: DatabaseManager, filePath: string, record: SessionFailureRecord): void {
  dbManager.getDb().prepare(`
    INSERT INTO extension_metadata (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(failureKey(filePath), JSON.stringify(record));
}

export function deleteFailureRecord(dbManager: DatabaseManager, filePath: string): void {
  dbManager.getDb().prepare('DELETE FROM extension_metadata WHERE key = ?').run(failureKey(filePath));
}

export function matchesFailureRecord(
  record: SessionFailureRecord | undefined,
  stat: { size: number; mtimeMs: number },
): boolean {
  return Boolean(record && record.size === stat.size && record.mtimeMs === Math.trunc(stat.mtimeMs));
}

/**
 * True when a checkpoint can safely resume at its recorded byte offset.
 * Any projection, identity, timestamp, fingerprint or indexed-session mismatch
 * forces a full rescan from byte 0.
 */
export function checkpointIsValid(
  dbManager: DatabaseManager,
  filePath: string,
  checkpoint: SessionCheckpoint | undefined,
  stat: SessionFileStat,
): boolean {
  if (!checkpoint || checkpoint.version !== CHECKPOINT_VERSION) return false;
  if (!Number.isSafeInteger(checkpoint.offset) || checkpoint.offset < 0) return false;
  if (checkpoint.size !== checkpoint.offset) return false;
  if (checkpoint.offset > stat.size) return false;
  if (checkpoint.projection !== dbManager.sessionProjectionKey) return false;
  if (checkpoint.ino !== stat.ino || checkpoint.dev !== stat.dev) return false;
  if (!checkpoint.header?.id || !checkpoint.header.cwd || !checkpoint.header.startedAt) return false;
  if (stat.size === checkpoint.offset
    && (checkpoint.mtimeMs !== stat.mtimeMs || checkpoint.ctimeMs !== stat.ctimeMs)) {
    return false;
  }
  if (checkpoint.fingerprint !== fingerprintFile(filePath, checkpoint.offset)) return false;
  const sessionRow = dbManager.getDb().prepare('SELECT id FROM sessions WHERE id = ?').get(checkpoint.header.id);
  return Boolean(sessionRow);
}

/** Delete checkpoints whose session was pruned or whose file row no longer exists. */
export function pruneOrphanCheckpoints(dbManager: DatabaseManager): void {
  dbManager.getDb().prepare(`
    DELETE FROM extension_metadata
    WHERE key LIKE ?
      AND NOT EXISTS (
        SELECT 1 FROM session_files sf
        WHERE sf.path = substr(extension_metadata.key, length(?) + 1)
      )
  `).run(`${SESSION_CHECKPOINT_PREFIX}%`, SESSION_CHECKPOINT_PREFIX);
}

/** Delete failure records for paths no longer discovered in a full-scope scan. */
export function pruneMissingFailureRecords(dbManager: DatabaseManager, discoveredPaths: ReadonlySet<string>): void {
  const rows = dbManager.getDb().prepare(
    'SELECT key FROM extension_metadata WHERE key LIKE ?',
  ).all(`${SESSION_FAILURE_PREFIX}%`) as Array<{ key: string }>;
  for (const row of rows) {
    const filePath = row.key.slice(SESSION_FAILURE_PREFIX.length);
    if (!discoveredPaths.has(filePath)) {
      dbManager.getDb().prepare('DELETE FROM extension_metadata WHERE key = ?').run(row.key);
    }
  }
}
