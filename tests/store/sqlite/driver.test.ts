import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { bunSqliteDriver } from '../../../src/store/sqlite/bun-driver.js';
import { openSqliteDatabase } from '../../../src/store/sqlite/index.js';
import { nodeSqliteDriver } from '../../../src/store/sqlite/node-driver.js';
import type { SqliteDriver } from '../../../src/store/sqlite/types.js';
import { rmTestDirSync } from '../../helpers/cleanup.js';

const drivers: SqliteDriver[] = [];
if (isBuiltin('node:sqlite')) drivers.push(nodeSqliteDriver);
if (process.versions.bun) drivers.push(bunSqliteDriver);

describe('SQLite runtime driver selection', () => {
  it('opens through the driver available in this runtime', () => {
    const db = openSqliteDatabase(':memory:');
    try {
      assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    } finally {
      db.close();
    }
  });
});

/**
 * The driver contract from src/store/sqlite/types.ts: the slice of the
 * better-sqlite3 API the store relies on (issue #137).
 */
for (const driver of drivers) {
  const open = driver.open;
  describe(`SQLite driver contract: ${driver.name}`, () => {
    let tmpDir: string;
    let dbPath: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-sqlite-driver-'));
      dbPath = path.join(tmpDir, 'test.db');
    });

    afterEach(() => {
      rmTestDirSync(tmpDir);
    });

    it('returns plain-object rows, run() results and undefined for a missing row', () => {
      const db = open(dbPath);
      try {
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, x TEXT)');
        const result = db.prepare('INSERT INTO t (x) VALUES (?)').run('a');
        assert.deepStrictEqual(result, { changes: 1, lastInsertRowid: 1 });
        db.prepare('INSERT INTO t (x) VALUES (@x)').run({ x: 'b' });
        if (driver.name === 'bun:sqlite') {
          assert.throws(() => db.prepare('INSERT INTO t (x) VALUES (@x)').run({}), /parameter/i);
        }

        assert.deepStrictEqual(db.prepare('SELECT x FROM t WHERE id = ?').get(1), { x: 'a' });
        assert.deepStrictEqual(db.prepare('SELECT x FROM t ORDER BY id').all(), [{ x: 'a' }, { x: 'b' }]);
        assert.deepStrictEqual([...db.prepare('SELECT x FROM t ORDER BY id').iterate()], [{ x: 'a' }, { x: 'b' }]);
        assert.equal(db.prepare('SELECT x FROM t WHERE id = ?').get(99), undefined);
      } finally {
        db.close();
      }
    });

    it('waits 5000 ms for locks by default and honors the timeout option', () => {
      const byDefault = open(dbPath);
      const custom = open(dbPath, { timeout: 0 });
      try {
        assert.equal(byDefault.pragma('busy_timeout', { simple: true }), 5000);
        assert.equal(custom.pragma('busy_timeout', { simple: true }), 0);
      } finally {
        byDefault.close();
        custom.close();
      }
    });

    it('enforces foreign keys by default', () => {
      const db = open(dbPath);
      try {
        assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
      } finally {
        db.close();
      }
    });

    it('pragma() returns rows, or the first value with simple', () => {
      const db = open(dbPath);
      try {
        assert.deepStrictEqual(db.pragma('journal_mode = WAL'), [{ journal_mode: 'wal' }]);
        assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
        assert.deepStrictEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
      } finally {
        db.close();
      }
    });

    it('transaction() commits, rolls back on throw and nests through savepoints', () => {
      const db = open(dbPath);
      try {
        db.exec('CREATE TABLE t (x TEXT)');
        const insert = db.prepare('INSERT INTO t VALUES (?)');
        const count = () => db.prepare('SELECT COUNT(*) AS n FROM t').get().n;

        assert.equal(db.transaction((value: string) => { insert.run(value); return 'done'; })('a'), 'done');
        assert.equal(count(), 1);

        assert.throws(() => db.transaction(() => { insert.run('b'); throw new Error('boom'); })(), /boom/);
        assert.equal(count(), 1);

        db.transaction(() => {
          insert.run('outer');
          assert.throws(() => db.transaction(() => { insert.run('inner'); throw new Error('inner'); })(), /inner/);
          db.transaction(() => insert.run('kept'))();
        })();
        assert.deepStrictEqual(
          db.prepare('SELECT x FROM t ORDER BY rowid').all().map((row: { x: string }) => row.x),
          ['a', 'outer', 'kept'],
        );
      } finally {
        db.close();
      }
    });

    it('preserves the original error when SQLite rolls back a nested transaction', () => {
      const db = open(dbPath);
      try {
        db.exec('CREATE TABLE t (x TEXT UNIQUE)');
        db.prepare('INSERT INTO t VALUES (?)').run('existing');
        const insert = db.prepare('INSERT INTO t VALUES (?)');

        assert.throws(() => db.transaction(() => {
          insert.run('outer');
          db.transaction(() => {
            db.prepare('INSERT OR ROLLBACK INTO t VALUES (?)').run('existing');
          })();
        })(), (error: unknown) => {
          const code = (error as { code?: string }).code;
          assert.ok(code === 'SQLITE_CONSTRAINT' || code?.startsWith('SQLITE_CONSTRAINT_'));
          return true;
        });
        assert.deepStrictEqual(db.prepare('SELECT x FROM t').all(), [{ x: 'existing' }]);
      } finally {
        db.close();
      }
    });

    it('transaction() rejects an async function and rolls it back', async () => {
      const db = open(dbPath);
      try {
        db.exec('CREATE TABLE t (x TEXT)');
        const insert = db.prepare('INSERT INTO t VALUES (?)');
        const pending: Promise<void>[] = [];
        const asyncFn = () => {
          insert.run('a');
          const promise = Promise.resolve();
          pending.push(promise);
          return promise;
        };

        assert.throws(() => db.transaction(asyncFn)(), /cannot return a promise/);
        assert.throws(() => db.transaction(() => db.transaction(asyncFn)())(), /cannot return a promise/);
        await Promise.all(pending);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t').get().n, 0);
      } finally {
        db.close();
      }
    });

    it('close() is idempotent', () => {
      const db = open(dbPath);
      db.close();
      db.close();
    });

    it('opens read-only and refuses writes with SQLITE_READONLY', () => {
      open(dbPath).close();
      const db = open(dbPath, { readonly: true });
      try {
        assert.throws(() => db.exec('CREATE TABLE t (x)'), (error: unknown) => {
          assert.equal((error as { code?: string }).code, 'SQLITE_READONLY');
          return true;
        });
      } finally {
        db.close();
      }
    });

    it('fileMustExist refuses a missing file with SQLITE_CANTOPEN', () => {
      for (const options of [{ fileMustExist: true }, { fileMustExist: true, readonly: true }]) {
        assert.throws(() => open(dbPath, options), (error: unknown) => {
          assert.equal((error as { code?: string }).code, 'SQLITE_CANTOPEN');
          return true;
        });
      }
      assert.equal(fs.existsSync(dbPath), false);
    });

    it('reports corruption as SQLITE_NOTADB or SQLITE_CORRUPT', () => {
      fs.writeFileSync(dbPath, Buffer.alloc(4096, 0x5a));
      assert.throws(() => {
        const db = open(dbPath);
        try {
          db.prepare('SELECT * FROM sqlite_master').all();
        } finally {
          db.close();
        }
      }, (error: unknown) => {
        assert.match(String((error as { code?: string }).code), /^SQLITE_(NOTADB|CORRUPT)$/);
        return true;
      });
    });

    it('backup() copies the database and reports progress at least once', async () => {
      const setup = open(dbPath);
      const copyPath = path.join(tmpDir, "copy's.db");
      const oldCopy = open(copyPath);
      oldCopy.exec('CREATE TABLE stale (x)');
      oldCopy.close();
      setup.exec("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('a')");
      setup.close();

      const db = open(dbPath, { readonly: true });
      try {
        let progressCalls = 0;
        const result = await db.backup(copyPath, { progress: () => { progressCalls += 1; } });
        assert.ok(progressCalls >= 1);
        assert.equal(result.remainingPages, 0);
        assert.ok(result.totalPages >= 1);
      } finally {
        db.close();
      }
      const copy = open(copyPath, { readonly: true });
      try {
        assert.deepStrictEqual(copy.prepare('SELECT x FROM t').all(), [{ x: 'a' }]);
        assert.throws(() => copy.prepare('SELECT * FROM stale').all(), /no such table/i);
      } finally {
        copy.close();
      }
    });

    it('supports FTS5 with the trigram tokenizer, bm25() and snippet()', () => {
      const db = open(dbPath);
      try {
        db.exec("CREATE VIRTUAL TABLE f USING fts5(content, tokenize='trigram')");
        db.prepare('INSERT INTO f (content) VALUES (?)').run('run npm test before commit');
        const row = db.prepare("SELECT bm25(f) AS rank, snippet(f, 0, '[', ']', '…', 4) AS s FROM f WHERE f MATCH ?")
          .get('npm');
        assert.equal(typeof row.rank, 'number');
        assert.match(row.s, /\[npm\]/);
      } finally {
        db.close();
      }
    });

    it('reports SQLITE_BUSY when another process holds the write lock', async () => {
      const setup = open(dbPath);
      setup.pragma('journal_mode = WAL');
      setup.exec('CREATE TABLE t (x)');
      setup.close();

      const holder = spawn(process.execPath, [
        '-e',
        `${isBuiltin('node:sqlite')
          ? `const { DatabaseSync } = require('node:sqlite');
         const db = new DatabaseSync(process.argv[1]);`
          : `const { Database } = require('bun:sqlite');
         const db = new Database(process.argv[1]);`}
         db.exec('BEGIN IMMEDIATE');
         process.stdout.write('locked');
         setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 2000);`,
        dbPath,
      ], { stdio: ['ignore', 'pipe', 'ignore'] });
      try {
        await new Promise<void>((resolve, reject) => {
          holder.once('error', reject);
          holder.stdout!.once('data', () => resolve());
        });
        const db = open(dbPath, { timeout: 0 });
        try {
          assert.throws(() => db.exec('BEGIN IMMEDIATE'), (error: unknown) => {
            assert.equal((error as { code?: string }).code, 'SQLITE_BUSY');
            return true;
          });
        } finally {
          db.close();
        }
      } finally {
        if (holder.exitCode === null && holder.signalCode === null) {
          const { promise, resolve } = Promise.withResolvers<void>();
          holder.once('close', resolve);
          holder.once('error', resolve);
          holder.kill();
          await promise;
        }
      }
    });
  });
}
