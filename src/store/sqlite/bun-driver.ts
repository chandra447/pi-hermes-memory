/** SQLite driver for Bun versions that do not provide `node:sqlite`. */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { assertNotPromise } from './assert-not-promise.js';
import type {
  SqliteBackupProgress,
  SqliteDatabase,
  SqliteDriver,
  SqliteOpenOptions,
  SqliteRunResult,
  SqliteStatement,
} from './types.js';

interface BunStatement {
  run(...params: any[]): SqliteRunResult;
  get(...params: any[]): any;
  all(...params: any[]): any[];
  iterate(...params: any[]): IterableIterator<any>;
}

interface BunDatabase {
  query(sql: string): BunStatement;
  exec(sql: string): void;
  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R;
  close(): void;
}

interface BunSqliteModule {
  Database: new (
    dbPath: string,
    options: { readonly: boolean; readwrite: boolean; create: boolean; strict: boolean },
  ) => BunDatabase;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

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

let cachedModule: BunSqliteModule | null = null;

function loadBunSqlite(): BunSqliteModule {
  if (cachedModule) return cachedModule;
  const require = createRequire(import.meta.url);
  cachedModule = require('bun:sqlite') as BunSqliteModule;
  return cachedModule;
}

function normalizeError(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return error;
  const sqliteError = error as { code?: unknown; errno?: unknown };
  const existingCode = typeof sqliteError.code === 'string' ? sqliteError.code : undefined;
  const errno = typeof sqliteError.errno === 'number' ? sqliteError.errno : undefined;
  const code = existingCode ?? (errno === undefined ? undefined : SQLITE_RESULT_CODE_NAMES[errno & 0xff]);
  if (code) {
    try {
      sqliteError.code = code;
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

class BunSqliteStatement implements SqliteStatement {
  constructor(private readonly statement: BunStatement) {}

  run(...params: any[]): SqliteRunResult {
    return withSqliteErrors(() => this.statement.run(...params));
  }

  get(...params: any[]): any {
    return withSqliteErrors(() => {
      const row = this.statement.get(...params);
      return row === null ? undefined : toPlainRow(row);
    });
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

export class BunSqliteDatabase implements SqliteDatabase {
  private readonly db: BunDatabase;
  private closed = false;

  constructor(private readonly dbPath: string, options: SqliteOpenOptions = {}) {
    const { Database } = loadBunSqlite();
    this.db = withSqliteErrors(() => new Database(dbPath, {
      readonly: options.readonly === true,
      readwrite: options.readonly !== true,
      create: options.readonly !== true && options.fileMustExist !== true,
      strict: true,
    }));
    this.pragma(`busy_timeout = ${options.timeout ?? DEFAULT_BUSY_TIMEOUT_MS}`);
    this.pragma('foreign_keys = ON');
  }

  prepare(sql: string): SqliteStatement {
    return new BunSqliteStatement(withSqliteErrors(() => this.db.query(sql)));
  }

  exec(sql: string): void {
    withSqliteErrors(() => this.db.exec(sql));
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  pragma(query: string, options: { simple?: boolean } = {}): unknown {
    const rows = this.prepare(`PRAGMA ${query}`).all();
    if (!options.simple) return rows;
    const first = rows[0];
    return first ? Object.values(first)[0] : undefined;
  }

  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    const wrapped = this.db.transaction((...args: A): R => {
      const result = fn(...args);
      assertNotPromise(result);
      return result;
    });
    return (...args: A): R => withSqliteErrors(() => wrapped(...args));
  }

  async backup(
    destination: string,
    options: { progress?: (info: SqliteBackupProgress) => unknown } = {},
  ): Promise<SqliteBackupProgress> {
    if (this.dbPath !== ':memory:' && path.resolve(destination) === path.resolve(this.dbPath)) {
      throw new Error('Cannot back up a database to itself');
    }
    const totalPages = Number(this.pragma('page_count', { simple: true }) ?? 0);
    const started: SqliteBackupProgress = { totalPages, remainingPages: totalPages };
    options.progress?.(started);
    try {
      fs.rmSync(destination, { force: true });
      const escapedPath = destination.replace(/'/g, "''");
      this.exec(`VACUUM INTO '${escapedPath}'`);
      const done = { totalPages, remainingPages: 0 };
      options.progress?.(done);
      return done;
    } catch (error) {
      throw normalizeError(error);
    }
  }
}

export const bunSqliteDriver: SqliteDriver = {
  name: 'bun:sqlite',
  open: (dbPath, options) => new BunSqliteDatabase(dbPath, options),
};