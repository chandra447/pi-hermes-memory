/**
 * SQLite driver on top of the runtime's built-in `node:sqlite`.
 *
 * Node (>= 22.13 without a flag) and Bun versions that ship `node:sqlite` use
 * this driver. Older Bun versions use `bun:sqlite` instead. Where node:sqlite
 * differs from the contract in `types.ts`, this driver adapts it: rows lose
 * their null prototype, `busy_timeout` defaults to 5000 ms instead of 0, and
 * `code` holds the SQLite result-code name instead of `ERR_SQLITE_ERROR`.
 *
 * The module is loaded on first open, never at import time: a failed load at
 * extension load bricks the whole extension (issue #117).
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type {
  SqliteBackupProgress,
  SqliteDatabase,
  SqliteDriver,
  SqliteOpenOptions,
  SqliteRunResult,
  SqliteStatement,
} from './types.js';
import { assertNotPromise } from './assert-not-promise.js';

type NodeSqliteModule = typeof import('node:sqlite');

/** better-sqlite3's default `timeout`. */
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
/** better-sqlite3's default number of pages copied per backup step. */
const BACKUP_PAGES_PER_STEP = 100;

/** Primary SQLite result codes (https://sqlite.org/rescode.html). */
const SQLITE_RESULT_CODE_NAMES: Record<number, string> = {
  1: 'SQLITE_ERROR',
  2: 'SQLITE_INTERNAL',
  3: 'SQLITE_PERM',
  4: 'SQLITE_ABORT',
  5: 'SQLITE_BUSY',
  6: 'SQLITE_LOCKED',
  7: 'SQLITE_NOMEM',
  8: 'SQLITE_READONLY',
  9: 'SQLITE_INTERRUPT',
  10: 'SQLITE_IOERR',
  11: 'SQLITE_CORRUPT',
  12: 'SQLITE_NOTFOUND',
  13: 'SQLITE_FULL',
  14: 'SQLITE_CANTOPEN',
  15: 'SQLITE_PROTOCOL',
  16: 'SQLITE_EMPTY',
  17: 'SQLITE_SCHEMA',
  18: 'SQLITE_TOOBIG',
  19: 'SQLITE_CONSTRAINT',
  20: 'SQLITE_MISMATCH',
  21: 'SQLITE_MISUSE',
  22: 'SQLITE_NOLFS',
  23: 'SQLITE_AUTH',
  24: 'SQLITE_FORMAT',
  25: 'SQLITE_RANGE',
  26: 'SQLITE_NOTADB',
};

let cachedModule: NodeSqliteModule | null = null;

function isSqliteExperimentalWarning(warning: string | Error, type: unknown): boolean {
  const name = typeof warning === 'string' ? type : warning.name;
  const message = typeof warning === 'string' ? warning : warning.message;
  return name === 'ExperimentalWarning' && /sqlite/i.test(message);
}

/**
 * Load `node:sqlite` once. Node 22 prints an ExperimentalWarning to stderr on
 * the first load, which lands in Pi's TUI; only that warning is dropped, and
 * only while the module loads.
 */
function loadNodeSqlite(): NodeSqliteModule {
  if (cachedModule) return cachedModule;
  const require = createRequire(import.meta.url);
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
    const type = typeof rest[0] === 'object' && rest[0] !== null ? (rest[0] as { type?: unknown }).type : rest[0];
    if (isSqliteExperimentalWarning(warning, type)) return;
    return (emitWarning as (...args: unknown[]) => void).call(this, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    cachedModule = require('node:sqlite') as NodeSqliteModule;
  } finally {
    process.emitWarning = emitWarning;
  }
  return cachedModule;
}

/** The SQLite result-code name of a `node:sqlite` error, or `undefined`. */
function sqliteErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const errcode = (error as { errcode?: unknown }).errcode;
  if (typeof errcode !== 'number') return undefined;
  return SQLITE_RESULT_CODE_NAMES[errcode & 0xff];
}

/** Put the SQLite result-code name into `code`, as better-sqlite3 does. */
function normalizeError(error: unknown): unknown {
  const code = sqliteErrorCode(error);
  if (code) {
    try {
      (error as { code?: string }).code = code;
    } catch {
      // A frozen error keeps its original code; callers also match messages.
    }
  }
  return error;
}

function withSqliteErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw normalizeError(error);
  }
}

function toPlainRow<T>(row: T): T {
  return row && typeof row === 'object' ? ({ ...row } as T) : row;
}

class NodeSqliteStatement implements SqliteStatement {
  private readonly statement: StatementSync;

  constructor(statement: StatementSync) {
    this.statement = statement;
  }

  run(...params: any[]): SqliteRunResult {
    // `changes` is a bigint only with `readBigInts`, which this driver never sets.
    return withSqliteErrors(() => this.statement.run(...params)) as SqliteRunResult;
  }

  get(...params: any[]): any {
    return withSqliteErrors(() => toPlainRow(this.statement.get(...params)));
  }

  all(...params: any[]): any[] {
    return withSqliteErrors(() => this.statement.all(...params).map(toPlainRow));
  }

  *iterate(...params: any[]): IterableIterator<any> {
    const iterator = withSqliteErrors(() => this.statement.iterate(...params));
    while (true) {
      const next = withSqliteErrors(() => iterator.next());
      if (next.done) return;
      yield toPlainRow(next.value);
    }
  }
}

export class NodeSqliteDatabase implements SqliteDatabase {
  private readonly db: DatabaseSync;
  private savepointCounter = 0;

  constructor(dbPath: string, options: SqliteOpenOptions = {}) {
    const { DatabaseSync } = loadNodeSqlite();
    if (options.fileMustExist && !options.readonly && dbPath !== ':memory:' && !fs.existsSync(dbPath)) {
      throw Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN', errcode: 14 });
    }
    this.db = withSqliteErrors(() => new DatabaseSync(dbPath, {
      readOnly: options.readonly === true,
      timeout: options.timeout ?? DEFAULT_BUSY_TIMEOUT_MS,
    }));
  }

  prepare(sql: string): SqliteStatement {
    return new NodeSqliteStatement(withSqliteErrors(() => this.db.prepare(sql)));
  }

  exec(sql: string): void {
    withSqliteErrors(() => this.db.exec(sql));
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  pragma(query: string, options: { simple?: boolean } = {}): unknown {
    const rows = this.prepare(`PRAGMA ${query}`).all();
    if (!options.simple) return rows;
    const first = rows[0];
    return first ? Object.values(first)[0] : undefined;
  }

  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return (...args: A): R => {
      if (this.db.isTransaction) {
        const savepoint = `hermes_sp_${++this.savepointCounter}`;
        this.exec(`SAVEPOINT ${savepoint}`);
        try {
          const result = fn(...args);
          assertNotPromise(result);
          this.exec(`RELEASE ${savepoint}`);
          return result;
        } catch (error) {
          if (this.db.isTransaction) {
            try {
              this.exec(`ROLLBACK TO ${savepoint}`);
              this.exec(`RELEASE ${savepoint}`);
            } catch {
              // Preserve the transaction callback's original error.
            }
          }
          throw error;
        }
      }

      this.exec('BEGIN');
      try {
        const result = fn(...args);
        assertNotPromise(result);
        this.exec('COMMIT');
        return result;
      } catch (error) {
        if (this.db.isTransaction) this.exec('ROLLBACK');
        throw error;
      }
    };
  }

  /**
   * `progress` runs after every step, the last one included, as in
   * better-sqlite3: node:sqlite skips it when the copy takes a single step, so
   * it is called once at the end.
   */
  async backup(
    destination: string,
    options: { progress?: (info: SqliteBackupProgress) => unknown } = {},
  ): Promise<SqliteBackupProgress> {
    const { backup } = loadNodeSqlite();
    let progressReported = false;
    try {
      const totalPages = await backup(this.db, destination, {
        rate: BACKUP_PAGES_PER_STEP,
        progress: (info) => {
          progressReported = true;
          options.progress?.(info);
        },
      });
      const done = { totalPages, remainingPages: 0 };
      if (!progressReported) options.progress?.(done);
      return done;
    } catch (error) {
      throw normalizeError(error);
    }
  }
}

export const nodeSqliteDriver: SqliteDriver = {
  name: 'node:sqlite',
  open: (dbPath, options) => new NodeSqliteDatabase(dbPath, options),
};
