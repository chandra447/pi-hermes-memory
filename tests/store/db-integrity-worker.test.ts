import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openSqliteDatabase } from '#sqlite';
import {
  DATABASE_CLOSED_MESSAGE,
  DatabaseManager,
  SQLITE_BUSY_TIMEOUT_MS,
  isDatabaseBusyError,
} from '../../src/store/db.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const workerFilePath = path.join(testDir, '../../src/store/db-integrity-worker.mjs');
const dbSourcePath = path.join(testDir, '../../src/store/db.ts');

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function corruptSqliteError(): Error & { code: string } {
  const error = new Error('SQLITE_CORRUPT: database disk image is malformed') as Error & { code: string };
  error.code = 'SQLITE_CORRUPT';
  return error;
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path.basename(filePath)}`);
    await delay(5);
  }
}

function writeWorkerFixture(dir: string, name: string, body: string): URL {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return pathToFileURL(file);
}

function runWorkerDirect(dbPath: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(pathToFileURL(workerFilePath), {
      workerData: { dbPath },
      execArgv: [],
    });
    let message: Record<string, unknown> | undefined;
    let workerError: Error | undefined;
    worker.once('message', (value: unknown) => {
      message = value as Record<string, unknown>;
    });
    worker.once('error', (error) => {
      workerError = error;
    });
    worker.once('exit', (code) => {
      if (workerError) reject(workerError);
      else if (!message) reject(new Error(`worker exited with code ${code} before reporting`));
      else resolve(message);
    });
  });
}

function corruptRecoverableIndexPage(dbPath: string, indexName = 'idx_messages_timestamp'): void {
  const db = openSqliteDatabase(dbPath);
  const pageSize = db.pragma('page_size', { simple: true }) as number;
  const row = db.prepare(`
    SELECT pageno
    FROM dbstat
    WHERE name = ? AND pagetype IN ('internal', 'leaf')
    ORDER BY pageno ASC
    LIMIT 1
  `).get(indexName) as { pageno: number } | undefined;
  db.close();

  assert.ok(row, `dbstat did not find index page for ${indexName}`);
  assert.ok(row.pageno > 1, 'will not corrupt sqlite database header page');

  const buffer = fs.readFileSync(dbPath);
  const offset = (row.pageno - 1) * pageSize;
  for (let i = 0; i < 16 && offset + i < buffer.length; i++) {
    buffer[offset + i] ^= 0xff;
  }
  fs.writeFileSync(dbPath, buffer);

  const checkDb = openSqliteDatabase(dbPath);
  try {
    const rows = checkDb.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
    const ok = rows.length === 1 && Object.values(rows[0])[0] === 'ok';
    assert.equal(ok, false, 'test fixture must produce a quick_check failure');
  } finally {
    checkDb.close();
  }
}

describe('database startup integrity worker', () => {
  let tmpDir: string;
  let manager: DatabaseManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-integrity-worker-'));
    manager = new DatabaseManager(tmpDir);
  });

  afterEach(() => {
    manager.close();
    rmTestDirSync(tmpDir);
  });

  it('leaves the main event loop free while the startup scan is pending', async () => {
    manager.getDb();
    let scanDone = false;
    const wait = manager.waitForStartupIntegrityScan().then(() => {
      scanDone = true;
    });
    await delay(0);
    assert.equal(scanDone, false, 'a main-thread timer should run before the worker scan completes');
    await wait;
    assert.equal(manager.getLastRecovery(), null);
  });

  it('skips the scan worker when quickCheckOnOpen is disabled', async () => {
    const marker = path.join(tmpDir, 'disabled-marker');
    const fixture = writeWorkerFixture(
      tmpDir,
      'disabled-worker.mjs',
      `import fs from 'node:fs';\nimport { parentPort } from 'node:worker_threads';\nfs.writeFileSync(${JSON.stringify(marker)}, 'started');\nparentPort.postMessage({ status: 'ok' });\n`,
    );
    (manager as any).integrityScanWorkerUrl = fixture;
    manager.setQuickCheckOnOpen(false);
    manager.getDb();
    await manager.waitForStartupIntegrityScan();
    await delay(30);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(manager.getLastRecovery(), null);
  });

  it('defers busy contention and retries without recovery or synchronous fallback', async () => {
    const counter = path.join(tmpDir, 'busy-count');
    const fixture = writeWorkerFixture(
      tmpDir,
      'busy-worker.mjs',
      `import fs from 'node:fs';\nimport { parentPort } from 'node:worker_threads';\nconst file = ${JSON.stringify(counter)};\nconst count = (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0) + 1;\nfs.writeFileSync(file, String(count));\nparentPort.postMessage(count === 1 ? { status: 'error', code: 'SQLITE_BUSY', message: 'database is locked' } : { status: 'ok' });\n`,
    );
    (manager as any).integrityScanWorkerUrl = fixture;
    (manager as any).startupIntegrityBusyDelaysMs = [5, 5, 5];

    manager.getDb();
    await manager.waitForStartupIntegrityScan();

    assert.equal(Number(fs.readFileSync(counter, 'utf8')), 2);
    assert.equal(manager.getLastRecovery(), null);
  });

  it('stops retrying after the bounded busy deferral limit', async () => {
    const counter = path.join(tmpDir, 'busy-exhausted-count');
    const fixture = writeWorkerFixture(
      tmpDir,
      'busy-exhausted-worker.mjs',
      `import fs from 'node:fs';\nimport { parentPort } from 'node:worker_threads';\nconst file = ${JSON.stringify(counter)};\nconst count = (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0) + 1;\nfs.writeFileSync(file, String(count));\nparentPort.postMessage({ status: 'error', code: 'SQLITE_LOCKED', message: 'database table is locked' });\n`,
    );
    (manager as any).integrityScanWorkerUrl = fixture;
    (manager as any).startupIntegrityBusyDelaysMs = [2, 2, 2];

    manager.getDb();
    await manager.waitForStartupIntegrityScan();

    assert.equal(Number(fs.readFileSync(counter, 'utf8')), 4);
    assert.equal(manager.getLastRecovery(), null);
    assert.equal(fs.readdirSync(tmpDir).some((name) => name.startsWith('sessions.db.corrupt-')), false);
  });

  it('falls back to the deferred main-thread scan when the worker fails', async () => {
    let db = manager.getDb();
    db.prepare(`
      INSERT INTO memories (project, target, content, created, last_referenced)
      VALUES (?, ?, ?, ?, ?)
    `).run(null, 'memory', 'recoverable memory', '2026-05-03', '2026-05-03');
    manager.close();
    corruptRecoverableIndexPage(path.join(tmpDir, 'sessions.db'));

    const brokenWorker = writeWorkerFixture(tmpDir, 'broken-worker.mjs', `throw new Error('boom');\n`);
    manager = new DatabaseManager(tmpDir);
    (manager as any).integrityScanWorkerUrl = brokenWorker;
    db = manager.getDb();
    await manager.waitForStartupIntegrityScan();

    assert.equal(manager.getLastRecovery()?.strategy, 'rebuilt');
    assert.ok(fs.readdirSync(tmpDir).some((name) => name.startsWith('sessions.db.corrupt-')));
    db = manager.getDb();
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM memories').get() as { count: number }).count, 1);
  });

  it('cancels a scheduled scan on close so only the reopened generation starts', async () => {
    const marker = path.join(tmpDir, 'scheduled-marker');
    const fixture = writeWorkerFixture(
      tmpDir,
      'scheduled-worker.mjs',
      `import fs from 'node:fs';\nimport { parentPort } from 'node:worker_threads';\nfs.appendFileSync(${JSON.stringify(marker)}, 'x');\nparentPort.postMessage({ status: 'ok' });\n`,
    );
    (manager as any).integrityScanWorkerUrl = fixture;

    manager.getDb();
    manager.close();
    manager.getDb();
    await manager.waitForStartupIntegrityScan();

    assert.equal(fs.readFileSync(marker, 'utf8'), 'x');
    assert.equal(manager.getLastRecovery(), null);
  });

  it('terminates an active worker on close and settles the startup wait', async () => {
    const marker = path.join(tmpDir, 'active-marker');
    const fixture = writeWorkerFixture(
      tmpDir,
      'active-worker.mjs',
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'started');\nsetInterval(() => {}, 1000);\n`,
    );
    (manager as any).integrityScanWorkerUrl = fixture;

    manager.getDb();
    await waitForFile(marker);
    manager.close();
    await Promise.race([
      manager.waitForStartupIntegrityScan(),
      delay(2000).then(() => { throw new Error('startup wait did not settle after close'); }),
    ]);
    assert.equal(manager.getLastRecovery(), null);
  });

  it('does not keep a child process alive after close while a scan is pending', async () => {
    const marker = path.join(tmpDir, 'child-marker');
    const fixture = writeWorkerFixture(
      tmpDir,
      'child-worker.mjs',
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'started');\nsetInterval(() => {}, 1000);\n`,
    );
    const childDir = path.join(tmpDir, 'child-db');
    fs.mkdirSync(childDir);
    const childScript = path.join(tmpDir, 'child.mts');
    fs.writeFileSync(childScript, `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const { DatabaseManager } = await import(pathToFileURL(process.env.DB_SOURCE!).href);
const manager = new DatabaseManager(process.env.DB_DIR!);
manager.integrityScanWorkerUrl = pathToFileURL(process.env.WORKER_FIXTURE!);
manager.startupIntegrityBusyDelaysMs = [];
manager.getDb();
const deadline = Date.now() + 5000;
while (!fs.existsSync(process.env.MARKER!) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 5));
}
if (!fs.existsSync(process.env.MARKER!)) process.exit(3);
manager.close();
`);
    const args = process.versions.bun ? [childScript] : ['--import', 'tsx', childScript];
    const result = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        DB_SOURCE: dbSourcePath,
        DB_DIR: childDir,
        WORKER_FIXTURE: fileURLToPath(fixture),
        MARKER: marker,
      },
    });

    assert.equal(result.signal, null, `child did not exit promptly (stderr: ${result.stderr})`);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(marker));
  });

  it('recovers through the worker and keeps stored content out of recovery output', async () => {
    const sentinel = 'SENTINEL_MEMORY_CONTENT_7c1f';
    let db = manager.getDb();
    db.prepare(`
      INSERT INTO memories (project, target, content, created, last_referenced)
      VALUES (?, ?, ?, ?, ?)
    `).run(null, 'memory', sentinel, '2026-05-03', '2026-05-03');
    db.prepare(`
      INSERT INTO sessions (id, project, cwd, started_at)
      VALUES (?, ?, ?, ?)
    `).run('worker-recovery-session', 'worker-recovery', '/work/worker', '2026-05-03T00:00:00Z');
    for (let i = 0; i < 30; i++) {
      db.prepare(`
        INSERT INTO messages (id, session_id, role, content, timestamp)
        VALUES (?, ?, ?, ?, ?)
      `).run(`worker-msg-${i}`, 'worker-recovery-session', i % 2 === 0 ? 'user' : 'assistant', `message ${i}`, `2026-05-03T00:${String(i).padStart(2, '0')}:00Z`);
    }
    manager.close();
    corruptRecoverableIndexPage(path.join(tmpDir, 'sessions.db'));

    manager = new DatabaseManager(tmpDir);
    db = manager.getDb();
    await manager.waitForStartupIntegrityScan();

    const recovery = manager.getLastRecovery();
    assert.equal(recovery?.strategy, 'rebuilt');
    assert.equal(JSON.stringify(recovery).includes(sentinel), false);
    db = manager.getDb();
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM memories').get() as { count: number }).count, 1);
  });

  it('opens a read-only WAL database without SHM and passes quick_check', async () => {
    const sourceDir = path.join(tmpDir, 'wal-source');
    const copyDir = path.join(tmpDir, 'wal-copy');
    fs.mkdirSync(sourceDir);
    fs.mkdirSync(copyDir);
    const sourcePath = path.join(sourceDir, 'sessions.db');
    const copyPath = path.join(copyDir, 'sessions.db');

    const source = openSqliteDatabase(sourcePath);
    try {
      source.exec('PRAGMA journal_mode = WAL');
      source.exec('PRAGMA wal_autocheckpoint = 0');
      source.exec('CREATE TABLE t (x INTEGER)');
      source.exec('INSERT INTO t VALUES (42)');
      const walPath = `${sourcePath}-wal`;
      assert.ok(fs.existsSync(walPath) && fs.statSync(walPath).size > 0, 'fixture must have WAL frames');
      fs.copyFileSync(sourcePath, copyPath);
      fs.copyFileSync(walPath, `${copyPath}-wal`);
    } finally {
      source.close();
    }
    assert.equal(fs.existsSync(`${copyPath}-shm`), false);

    const result = await runWorkerDirect(copyPath);
    assert.deepEqual(result, { status: 'ok' });
  });

  it('drops only the sqlite experimental warning while the worker loads the sqlite module', async () => {
    const integrityWorker = await import(pathToFileURL(workerFilePath).href);
    assert.equal(
      typeof integrityWorker.withSuppressedSqliteWarning,
      'function',
      'the integrity worker must export its sqlite warning suppression',
    );
    const seen: Array<{ warning: unknown; type: unknown }> = [];
    const spy = function (this: unknown, warning: unknown, ...rest: unknown[]) {
      const type = typeof rest[0] === 'object' && rest[0] !== null ? (rest[0] as { type?: unknown }).type : rest[0];
      seen.push({ warning, type });
    };
    const original = process.emitWarning;
    process.emitWarning = spy as typeof process.emitWarning;
    let loaded: unknown;
    try {
      loaded = integrityWorker.withSuppressedSqliteWarning(() => {
        process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
        process.emitWarning('SQLite is an experimental feature and might change at any time', { type: 'ExperimentalWarning' });
        process.emitWarning({ name: 'ExperimentalWarning', message: 'SQLite is an experimental feature' }, 'ExperimentalWarning');
        process.emitWarning('sqlite module note', 'DeprecationWarning');
        process.emitWarning('something else is experimental', 'ExperimentalWarning');
        return 'loaded-module';
      });
      assert.equal(process.emitWarning, spy, 'the warning emitter must be restored after the load');
    } finally {
      process.emitWarning = original;
    }
    assert.equal(loaded, 'loaded-module');
    assert.deepEqual(seen, [
      { warning: 'sqlite module note', type: 'DeprecationWarning' },
      { warning: 'something else is experimental', type: 'ExperimentalWarning' },
    ]);
  });

  it('does not print the sqlite experimental warning to stderr when the worker loads the sqlite module', () => {
    const dbPath = path.join(tmpDir, 'quiet-scan.db');
    const db = openSqliteDatabase(dbPath);
    db.exec('CREATE TABLE quiet (x INTEGER)');
    db.exec('INSERT INTO quiet VALUES (1)');
    db.close();
    const childScript = path.join(tmpDir, 'quiet-child.mjs');
    fs.writeFileSync(childScript, `import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
const worker = new Worker(pathToFileURL(process.env.WORKER_FILE), { workerData: { dbPath: process.env.DB_PATH }, execArgv: [] });
worker.once('message', (value) => { process.stdout.write(JSON.stringify(value)); });
worker.once('error', () => { process.exitCode = 1; });
worker.once('exit', (code) => { if (!process.exitCode) process.exitCode = code === 0 ? 0 : 1; });
`);
    const result = spawnSync(process.execPath, [childScript], {
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, WORKER_FILE: workerFilePath, DB_PATH: dbPath },
    });
    assert.equal(result.signal, null, `child did not exit promptly (stderr: ${result.stderr})`);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status: 'ok' });
    const leaked = String(result.stderr)
      .split('\n')
      .filter((line) => /experimentalwarning/i.test(line) && /sqlite/i.test(line));
    assert.deepEqual(leaked, [], `worker leaked the sqlite experimental warning: ${result.stderr}`);
  });

  it('emits the existing database.quick-check timing label once under PI_TIMING', async () => {
    const lines: string[] = [];
    const originalError = console.error;
    const previousTiming = process.env.PI_TIMING;
    process.env.PI_TIMING = '1';
    console.error = ((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    }) as typeof console.error;
    try {
      manager.getDb();
      await manager.waitForStartupIntegrityScan();
    } finally {
      console.error = originalError;
      if (previousTiming === undefined) delete process.env.PI_TIMING;
      else process.env.PI_TIMING = previousTiming;
    }
    const quickCheckLines = lines.filter((line) => line.includes('[pi-hermes-memory timing] database.quick-check:'));
    assert.equal(quickCheckLines.length, 1);
  });

  it('classifies busy and locked errors while excluding corruption and closed errors', () => {
    assert.equal(isDatabaseBusyError(Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' })), true);
    assert.equal(isDatabaseBusyError(Object.assign(new Error('snapshot'), { code: 'SQLITE_BUSY_SNAPSHOT' })), true);
    assert.equal(isDatabaseBusyError(Object.assign(new Error('locked'), { code: 'SQLITE_LOCKED' })), true);
    assert.equal(isDatabaseBusyError(Object.assign(new Error('locked code'), { errcode: 6 })), true);
    assert.equal(isDatabaseBusyError(Object.assign(new Error('extended busy'), { errcode: 517 })), true);
    assert.equal(isDatabaseBusyError(Object.assign(new Error('extended locked'), { errno: 262 })), true);
    assert.equal(isDatabaseBusyError(new Error('database is locked')), true);
    assert.equal(isDatabaseBusyError(new Error('database table is locked')), true);
    assert.equal(isDatabaseBusyError(Object.assign(new Error('corrupt'), { code: 'SQLITE_CORRUPT', errcode: 11 })), false);
    assert.equal(isDatabaseBusyError(new Error('database disk image is malformed')), false);
    assert.equal(isDatabaseBusyError(new Error(DATABASE_CLOSED_MESSAGE)), false);
    assert.equal(isDatabaseBusyError(Object.assign(new Error(DATABASE_CLOSED_MESSAGE), { code: 'SQLITE_BUSY' })), false);
    assert.equal(isDatabaseBusyError(null), false);
  });

  it('scopes busy_timeout and restores it only on the same open handle', () => {
    const db = manager.getDb();
    const readTimeout = () => Number(db.pragma('busy_timeout', { simple: true }));
    assert.equal(readTimeout(), SQLITE_BUSY_TIMEOUT_MS);

    let inside = 0;
    const result = manager.withBusyTimeout(123, () => {
      inside = readTimeout();
      return 'ok';
    });
    assert.equal(result, 'ok');
    assert.equal(inside, 123);
    assert.equal(readTimeout(), SQLITE_BUSY_TIMEOUT_MS);

    assert.throws(() => {
      manager.withBusyTimeout(50, () => {
        assert.equal(readTimeout(), 50);
        throw new Error('operation failed');
      });
    }, /operation failed/);
    assert.equal(readTimeout(), SQLITE_BUSY_TIMEOUT_MS);

    manager.withBusyTimeout(100, () => {
      assert.equal(readTimeout(), 100);
      manager.withBusyTimeout(200, () => {
        assert.equal(readTimeout(), 200);
      });
      assert.equal(readTimeout(), 100);
    });
    assert.equal(readTimeout(), SQLITE_BUSY_TIMEOUT_MS);

    assert.throws(() => manager.withBusyTimeout(-1, () => {}), RangeError);
    assert.throws(() => manager.withBusyTimeout(1.5, () => {}), RangeError);

    manager.withBusyTimeout(75, () => {
      assert.equal(readTimeout(), 75);
      manager.close();
      const replacement = manager.getDb();
      assert.equal(Number(replacement.pragma('busy_timeout', { simple: true })), SQLITE_BUSY_TIMEOUT_MS);
    });
    assert.equal(Number(manager.getDb().pragma('busy_timeout', { simple: true })), SQLITE_BUSY_TIMEOUT_MS);

    const closedHandle = manager.getDb();
    assert.doesNotThrow(() => {
      manager.withBusyTimeout(10, () => {
        closedHandle.close();
      });
    });
  });

  it('does not recover or quarantine on a persistent non-corruption fallback error', async () => {
    const brokenWorker = writeWorkerFixture(tmpDir, 'ioerr-worker.mjs', `throw new Error('boom');\n`);
    (manager as any).integrityScanWorkerUrl = brokenWorker;
    (manager as any).assertIntegrityOk = () => {
      throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
    };

    manager.getDb();
    await manager.waitForStartupIntegrityScan();

    assert.equal(manager.getLastRecovery(), null);
    assert.equal(fs.existsSync(path.join(tmpDir, 'sessions.db.recovery-state.json')), false);
    assert.equal(fs.readdirSync(tmpDir).some((name) => name.startsWith('sessions.db.corrupt-')), false);
  });

  it('does not quarantine a healthy database when the recovery health probe hits an I/O error', () => {
    const db = manager.getDb();
    db.prepare(`
      INSERT INTO memories (project, target, content, created, last_referenced)
      VALUES (?, ?, ?, ?, ?)
    `).run(null, 'memory', 'healthy row', '2026-05-03', '2026-05-03');
    manager.close();

    manager = new DatabaseManager(tmpDir);
    const originalAssertIntegrityOk = (manager as any).assertIntegrityOk.bind(manager);
    let healthProbeCalls = 0;
    (manager as any).assertIntegrityOk = (handle: unknown, check: string, context: string) => {
      if (context === 'while joining corruption recovery') {
        healthProbeCalls++;
        throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
      }
      return originalAssertIntegrityOk(handle, check, context);
    };

    assert.throws(
      () => manager.recoverFromCorruption(corruptSqliteError()),
      /disk I\/O error/,
    );
    assert.equal(healthProbeCalls, 1);
    assert.equal(manager.getLastRecovery(), null);
    assert.equal(fs.readdirSync(tmpDir).some((name) => name.startsWith('sessions.db.corrupt-')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'sessions.db.recovery-state.json')), false);
    const healthy = manager.getDb();
    assert.equal((healthy.prepare('SELECT COUNT(*) AS count FROM memories').get() as { count: number }).count, 1);
  });

  it('skips the WAL checkpoint when closing against a terminating scan worker', async () => {
    const marker = path.join(tmpDir, 'checkpoint-worker-started');
    const fixture = writeWorkerFixture(
      tmpDir,
      'checkpoint-worker.mjs',
      `import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { workerData } from 'node:worker_threads';
const require = createRequire(import.meta.url);
let db;
if (isBuiltin('node:sqlite')) {
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(workerData.dbPath);
  db.exec('BEGIN');
  db.prepare('SELECT COUNT(*) AS count FROM sessions').get();
} else {
  const { Database } = require('bun:sqlite');
  db = new Database(workerData.dbPath);
  db.exec('BEGIN');
  db.query('SELECT COUNT(*) AS count FROM sessions').get();
}
fs.writeFileSync(${JSON.stringify(marker)}, 'started');
setInterval(() => {}, 1000);
`,
    );
    (manager as any).integrityScanWorkerUrl = fixture;

    const db = manager.getDb();
    const originalExec = db.exec.bind(db);
    const execCalls: string[] = [];
    db.exec = (sql: string): void => {
      execCalls.push(sql);
      originalExec(sql);
    };
    await waitForFile(marker);

    const started = Date.now();
    manager.close();
    const closeMs = Date.now() - started;
    assert.ok(closeMs < 1000, `close waited ${closeMs}ms on a terminating worker`);
    assert.equal(execCalls.some((sql) => sql.includes('wal_checkpoint')), false);
    await Promise.race([
      manager.waitForStartupIntegrityScan(),
      delay(2000).then(() => { throw new Error('startup wait did not settle after close'); }),
    ]);
  });

  it('detaches a cancelled scan synchronously so an immediate reopen schedules a fresh scan', async () => {
    const marker = path.join(tmpDir, 'reopen-marker');
    const fixture = writeWorkerFixture(
      tmpDir,
      'reopen-worker.mjs',
      `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(marker)}, 'x');
setInterval(() => {}, 1000);
`,
    );
    (manager as any).integrityScanWorkerUrl = fixture;

    manager.getDb();
    await waitForFile(marker);
    while (fs.readFileSync(marker, 'utf8').length < 1) await delay(5);

    manager.close();
    manager.getDb();
    const deadline = Date.now() + 5000;
    while (fs.readFileSync(marker, 'utf8').length < 2) {
      if (Date.now() >= deadline) {
        throw new Error('reopened manager did not schedule a fresh scan');
      }
      await delay(5);
    }
    assert.equal(fs.readFileSync(marker, 'utf8').length, 2);

    manager.close();
    await manager.waitForStartupIntegrityScan();
  });

  it('propagates rename permission failures without synchronous retries', () => {
    const originalRenameSync = fs.renameSync;
    let backupRenameAttempts = 0;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).includes('sessions.db.corrupt-')) {
        backupRenameAttempts++;
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return originalRenameSync(from, to);
    }) as typeof fs.renameSync;
    try {
      fs.writeFileSync(path.join(tmpDir, 'sessions.db'), 'not a sqlite database');
      manager = new DatabaseManager(tmpDir);
      assert.throws(
        () => manager.recoverFromCorruption(corruptSqliteError()),
        /permission denied/,
      );
      assert.equal(backupRenameAttempts, 1);
    } finally {
      fs.renameSync = originalRenameSync;
    }
  });
});
