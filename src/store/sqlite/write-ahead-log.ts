import type { SqliteDatabase } from './types.ts';

/**
 * Switch a connection to WAL and flush at checkpoints instead of every commit.
 *
 * A power cut can then drop the latest commits but cannot corrupt the file.
 * That holds only in WAL mode, and SQLite reports a refused switch by returning
 * the old mode instead of throwing, so other modes keep the default FULL level.
 * The level is per connection and its default differs between Node and Bun.
 */
export function enableWriteAheadLog(db: Pick<SqliteDatabase, 'exec' | 'pragma'>): void {
  if (db.pragma('journal_mode = WAL', { simple: true }) === 'wal') {
    db.exec('PRAGMA synchronous = NORMAL');
  }
}
