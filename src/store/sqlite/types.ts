/**
 * The SQLite API the store is written against: the slice of better-sqlite3 it
 * uses. Every driver implements it with the same behavior:
 *
 * - rows are plain objects; a missing row is `undefined`;
 * - `busy_timeout` defaults to 5000 ms;
 * - errors carry the SQLite result-code name in `code` (`SQLITE_BUSY`,
 *   `SQLITE_CORRUPT`, ...);
 * - `transaction(fn)` nests through savepoints and rejects an async `fn`;
 * - `backup()` reports progress at least once;
 * - `close()` is idempotent.
 */

export interface SqliteOpenOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
  /** Milliseconds to wait for a lock held by another connection. */
  timeout?: number;
}

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqliteBackupProgress {
  totalPages: number;
  remainingPages: number;
}

export interface SqliteStatement {
  run(...params: any[]): SqliteRunResult;
  get(...params: any[]): any;
  all(...params: any[]): any[];
  iterate(...params: any[]): IterableIterator<any>;
}

export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
  /**
   * Run `PRAGMA <query>` and return its rows; with `simple`, the first column
   * of the first row.
   */
  pragma(query: string, options?: { simple?: boolean }): unknown;
  /**
   * Wrap `fn` in a transaction: BEGIN/COMMIT at the top level, a SAVEPOINT
   * when called inside another transaction. A throw rolls back and is rethrown.
   */
  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R;
  /** Online backup of this database into `destination`. */
  backup(
    destination: string,
    options?: { progress?: (info: SqliteBackupProgress) => unknown },
  ): Promise<SqliteBackupProgress>;
}

export interface SqliteDriver {
  readonly name: string;
  open(dbPath: string, options?: SqliteOpenOptions): SqliteDatabase;
}
