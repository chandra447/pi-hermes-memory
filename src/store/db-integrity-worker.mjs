import { parentPort, workerData } from 'node:worker_threads';
import { createRequire, isBuiltin } from 'node:module';

const dbPath = workerData && typeof workerData.dbPath === 'string' ? workerData.dbPath : '';
const require = createRequire(import.meta.url);

function closeQuietly(handle) {
  if (!handle) return;
  try {
    handle.close();
  } catch {
    // Best effort: the worker is done with the file either way.
  }
}

function openReadOnly(file) {
  if (isBuiltin('node:sqlite')) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true, timeout: 0 });
    return {
      all(sql) {
        return db.prepare(sql).all();
      },
      exec(sql) {
        db.exec(sql);
      },
      close() {
        if (db.isOpen) db.close();
      },
    };
  }

  const { Database } = require('bun:sqlite');
  const db = new Database(file, { readonly: true, readwrite: false, create: false, strict: true });
  return {
    all(sql) {
      return db.query(sql).all();
    },
    exec(sql) {
      db.exec(sql);
    },
    close() {
      db.close();
    },
  };
}

function errorResult(error) {
  const object = error && typeof error === 'object' ? error : {};
  const code = typeof object.code === 'string' ? object.code : undefined;
  const rawErrcode = typeof object.errcode === 'number'
    ? object.errcode
    : typeof object.errno === 'number'
      ? object.errno
      : typeof object.code === 'number' ? object.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return {
    status: 'error',
    ...(code ? { code } : {}),
    ...(rawErrcode !== undefined ? { errcode: rawErrcode } : {}),
    message,
  };
}

let handle = null;
let result;
try {
  if (!dbPath) {
    result = { status: 'error', code: 'ERR_INVALID_ARG', message: 'invalid integrity worker invocation' };
  } else {
    handle = openReadOnly(dbPath);
    handle.exec('PRAGMA busy_timeout = 0');
    const rows = handle.all('PRAGMA quick_check');
    const messages = rows.map((row) => String(Object.values(row)[0] ?? ''));
    const failures = messages.filter((message) => message.toLowerCase() !== 'ok');
    result = rows.length === 0 || failures.length > 0
      ? { status: 'corrupt', messages: failures.slice(0, 5) }
      : { status: 'ok' };
  }
} catch (error) {
  result = errorResult(error);
} finally {
  closeQuietly(handle);
}

parentPort?.postMessage(result);
