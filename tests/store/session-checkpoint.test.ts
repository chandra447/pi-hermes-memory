import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseManager } from '../../src/store/db.js';
import { indexAllSessions, indexLiveSessionAsync } from '../../src/store/session-indexer.js';
import { failureKey } from '../../src/store/session-checkpoint.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

const header = { type: 'session', id: 'check-session', cwd: '/test/project', timestamp: '2026-05-03T00:00:00Z' };
const message = (id: string, text: string, timestamp = header.timestamp) => ({
  type: 'message', id, timestamp,
  message: { role: 'user', content: [{ type: 'text', text }] },
});

describe('session checkpoints and streaming indexer', () => {
  let dir: string;
  let dbPath: string;
  let db: DatabaseManager;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-checkpoint-'));
    dbPath = path.join(dir, 'db');
    db = new DatabaseManager(dbPath);
  });

  afterEach(() => {
    db.close();
    rmTestDirSync(dir);
  });

  function manager(file: string) {
    return { getHeader: () => header, getEntries: () => [], getSessionFile: () => file };
  }

  it('reads only the bounded tail for a small append', async (t) => {
    const file = path.join(dir, 'append.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify(header),
      JSON.stringify(message('first', 'x'.repeat(2 * 1024 * 1024))),
    ].join('\n') + '\n');
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 1);

    fs.appendFileSync(file, JSON.stringify(message('second', 'small tail')) + '\n');
    let bytes = 0;
    const readSync = fs.readSync;
    const spy = t.mock.method(fs, 'readSync', (...args: Parameters<typeof fs.readSync>) => {
      const count = (readSync as Function)(...args) as number;
      bytes += count;
      return count;
    });
    try {
      assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 1);
    } finally {
      spy.mock.restore();
    }
    assert.ok(bytes < 64 * 1024, `read ${bytes} bytes for a small append`);
    assert.equal(db.getStats().messages, 2);
  });

  it('retains complete-prefix progress when the file grows during an async scan', async (t) => {
    const file = path.join(dir, 'grow.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify(header),
      JSON.stringify(message('large', 'x'.repeat(2 * 1024 * 1024))),
    ].join('\n') + '\n');
    const originalSize = fs.statSync(file).size;
    const tail = JSON.stringify(message('tail', 'appended during scan')) + '\n';
    let appended = false;
    const readSync = fs.readSync;
    const spy = t.mock.method(fs, 'readSync', (...args: Parameters<typeof fs.readSync>) => {
      const count = (readSync as Function)(...args) as number;
      if (!appended && count === 64 * 1024) {
        appended = true;
        setImmediate(() => fs.appendFileSync(file, tail));
      }
      return count;
    });
    try {
      assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 1);
    } finally {
      spy.mock.restore();
    }
    assert.ok(appended);
    const checkpoint = db.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?')
      .get(`session-index-v1:${file}`) as { value: string };
    assert.equal(JSON.parse(checkpoint.value).offset, originalSize);
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 1);
    assert.equal(db.getStats().messages, 2);
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 0);
  });

  it('invalidates the checkpoint and reprojects when custom types change', async () => {
    const file = path.join(dir, 'projection.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify(header),
      JSON.stringify(message('plain', 'ordinary text')),
      JSON.stringify({
        type: 'custom_message', id: 'custom', timestamp: header.timestamp,
        customType: 'example.input', display: false,
        content: [{ type: 'text', text: 'native input' }, { type: 'image', data: 'image-data', mimeType: 'image/png' }],
        details: { private: 'secret details' },
      }),
    ].join('\n') + '\n');
    db.close();
    db = new DatabaseManager(dbPath, { userMessageCustomTypes: ['example.input'] });
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 2);
    assert.equal(db.getStats().messages, 2);

    db.close();
    db = new DatabaseManager(dbPath, { userMessageCustomTypes: [] });
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.skipped, false);
    assert.equal(db.getStats().messages, 1);
    assert.equal(db.getDb().prepare('SELECT id FROM messages WHERE id = ?').get('custom'), undefined);

    db.close();
    db = new DatabaseManager(dbPath, { userMessageCustomTypes: ['example.input'] });
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 1);
    assert.equal(db.getStats().messages, 2);
  });

  it('detects a same-size in-place edit whose mtime was restored', async () => {
    const file = path.join(dir, 'same-size.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify(header),
      JSON.stringify(message('m1', 'original content')),
    ].join('\n') + '\n');
    await indexLiveSessionAsync(db, manager(file));
    const before = fs.statSync(file);
    // Filesystem ctime has coarse resolution on some hosts; ensure the edit
    // lands in a later timestamp while restoring mtime to the original value.
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    const updated = fs.readFileSync(file, 'utf8').replace('original content', 'modified content');
    assert.equal(Buffer.byteLength(updated), before.size);
    fs.writeFileSync(file, updated);
    fs.utimesSync(file, before.atime, before.mtime);

    const result = await indexLiveSessionAsync(db, manager(file));
    assert.equal(result?.skipped, false);
    const row = db.getDb().prepare('SELECT content FROM messages WHERE id = ?').get('m1') as { content: string };
    assert.equal(row.content, 'modified content');
    assert.equal(db.getStats().messages, 1);
  });

  it('rebuilds rows after truncation or replacement', async () => {
    const file = path.join(dir, 'replace.jsonl');
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('old', 'old message'))].join('\n') + '\n');
    await indexLiveSessionAsync(db, manager(file));
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('new', 'new message'))].join('\n') + '\n');
    await indexLiveSessionAsync(db, manager(file));
    assert.deepEqual(
      (db.getDb().prepare('SELECT id FROM messages').all() as Array<{ id: string }>).map(r => r.id),
      ['new'],
    );
    assert.equal(db.getStats().messages, 1);
  });

  it('leaves no partial searchable rows when publication fails after staging batches', async () => {
    const file = path.join(dir, 'batch-fail.jsonl');
    const entries = [header];
    for (let i = 0; i < 70; i++) entries.push(message(`m${i}`, `message ${i}`));
    fs.writeFileSync(file, entries.map(JSON.stringify).join('\n') + '\n');

    const original = db.withBusyTimeout.bind(db);
    let calls = 0;
    db.withBusyTimeout = ((ms: number, operation: () => unknown) => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('disk I/O failure'), { code: 'EIO' });
      return original(ms, operation);
    }) as typeof db.withBusyTimeout;
    try {
      await assert.rejects(() => indexLiveSessionAsync(db, manager(file)), /disk I\/O failure/);
    } finally {
      db.withBusyTimeout = original;
    }
    assert.equal(db.getStats().messages, 0);
    assert.equal(db.getStats().sessions, 0);
    assert.equal(db.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(failureKey(file)), undefined);
  });

  it('keeps existing rows unchanged when publication fails after staging a rewrite', async () => {
    const file = path.join(dir, 'atomic-rewrite.jsonl');
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('m1', 'original'))].join('\n') + '\n');
    await indexLiveSessionAsync(db, manager(file));
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('m1', 'rewritten'))].join('\n') + '\n');

    const original = db.withBusyTimeout.bind(db);
    db.withBusyTimeout = (() => {
      throw Object.assign(new Error('disk I/O failure'), { code: 'EIO' });
    }) as typeof db.withBusyTimeout;
    try {
      await assert.rejects(() => indexLiveSessionAsync(db, manager(file)), /disk I\/O failure/);
    } finally {
      db.withBusyTimeout = original;
    }
    const row = db.getDb().prepare('SELECT content FROM messages WHERE id = ?').get('m1') as { content: string };
    assert.equal(row.content, 'original');
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.skipped, false);
    assert.equal((db.getDb().prepare('SELECT content FROM messages WHERE id = ?').get('m1') as { content: string }).content, 'rewritten');
  });

  it('does not move a reused message id across sessions', async () => {
    const fileA = path.join(dir, 'a.jsonl');
    const fileB = path.join(dir, 'b.jsonl');
    fs.writeFileSync(fileA, [JSON.stringify(header), JSON.stringify(message('shared', 'from A'))].join('\n') + '\n');
    await indexLiveSessionAsync(db, manager(fileA));
    fs.writeFileSync(fileB, [
      JSON.stringify({ ...header, id: 'session-b' }),
      JSON.stringify({ ...message('shared', 'from B'), timestamp: '2026-05-03T00:02:00Z' }),
    ].join('\n') + '\n');
    await indexLiveSessionAsync(db, manager(fileB));
    const row = db.getDb().prepare('SELECT session_id, content FROM messages WHERE id = ?').get('shared') as { session_id: string; content: string };
    assert.deepEqual(row, { session_id: 'check-session', content: 'from A' });
    assert.equal(db.getStats().messages, 1);
  });

  it('revalidates the prefix inside a publication retry and discards stale staged rows', async () => {
    const file = path.join(dir, 'retry-revalidate.jsonl');
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('m1', 'original'))].join('\n') + '\n');
    const original = db.withBusyTimeout.bind(db);
    let calls = 0;
    db.withBusyTimeout = ((ms: number, operation: () => unknown) => {
      calls++;
      if (calls === 1) {
        const changed = fs.readFileSync(file, 'utf8').replace('original', 'modified');
        fs.writeFileSync(file, changed);
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      }
      return original(ms, operation);
    }) as typeof db.withBusyTimeout;
    try {
      assert.equal(await indexLiveSessionAsync(db, manager(file)), null);
    } finally {
      db.withBusyTimeout = original;
    }
    assert.equal(db.getStats().messages, 0);
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 1);
    assert.equal((db.getDb().prepare('SELECT content FROM messages WHERE id = ?').get('m1') as { content: string }).content, 'modified');
  });

  it('rolls back publication when the final transaction fails and retries cleanly', async () => {
    const file = path.join(dir, 'rollback.jsonl');
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('m1', 'hello'))].join('\n') + '\n');
    const driver = db.getDb();
    driver.exec("CREATE TRIGGER block_checkpoint BEFORE INSERT ON extension_metadata BEGIN SELECT RAISE(ABORT, 'publish blocked'); END");
    try {
      await assert.rejects(() => indexLiveSessionAsync(db, manager(file)), /publish blocked/);
      assert.equal(db.getStats().messages, 0);
      assert.equal(db.getStats().sessions, 0);
    } finally {
      driver.exec('DROP TRIGGER block_checkpoint');
    }
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 1);
    assert.equal(db.getStats().messages, 1);
  });

  it('preserves existing rows and records no failure on busy or abort errors', async () => {
    const file = path.join(dir, 'busy-preserve.jsonl');
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('kept', 'kept message'))].join('\n') + '\n');
    await indexLiveSessionAsync(db, manager(file));
    fs.appendFileSync(file, JSON.stringify(message('new', 'new message')) + '\n');

    const controller = new AbortController();
    const original = db.withBusyTimeout.bind(db);
    let calls = 0;
    db.withBusyTimeout = ((ms: number, operation: () => unknown) => {
      calls++;
      if (calls === 1) {
        controller.abort(new Error('stop indexing'));
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      }
      return original(ms, operation);
    }) as typeof db.withBusyTimeout;
    try {
      await assert.rejects(() => indexLiveSessionAsync(db, manager(file), { signal: controller.signal }));
    } finally {
      db.withBusyTimeout = original;
    }
    assert.deepEqual(
      (db.getDb().prepare('SELECT id FROM messages').all() as Array<{ id: string }>).map(r => r.id),
      ['kept'],
    );
    assert.equal(db.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(failureKey(file)), undefined);
  });

  it('manual full import reparses and replaces changed content with the same id', async () => {
    const file = path.join(dir, 'full-import.jsonl');
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('same-id', 'before edit'))].join('\n') + '\n');
    await indexLiveSessionAsync(db, manager(file));
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('same-id', 'after edit!'))].join('\n') + '\n');
    const result = indexAllSessions(db, dir);
    assert.equal(result.errors.length, 0);
    const row = db.getDb().prepare('SELECT content FROM messages WHERE id = ?').get('same-id') as { content: string };
    assert.equal(row.content, 'after edit!');
  });
});
