import { isBuiltin } from 'node:module';
import { bunSqliteDriver } from './bun-driver.ts';
import { nodeSqliteDriver } from './node-driver.ts';
import type { SqliteDatabase, SqliteOpenOptions } from './types.ts';

export type * from './types.ts';

/**
 * Open a database through the SQLite driver. Every store opens its connections
 * here, so this is the one place that picks the driver.
 */
export function openSqliteDatabase(dbPath: string, options?: SqliteOpenOptions): SqliteDatabase {
  const driver = isBuiltin('node:sqlite') ? nodeSqliteDriver : bunSqliteDriver;
  return driver.open(dbPath, options);
}
