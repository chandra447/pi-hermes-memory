import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseManager } from '../../src/store/db.js';
import { classifySessionFile, parseSessionFile } from '../../src/store/session-parser.js';
import {
  indexAllSessions,
  indexChangedSessions,
  indexLiveSession,
  indexLiveSessionAsync,
  needsBackfill,
  touchBackfillTimestamp,
} from '../../src/store/session-indexer.js';
import { failureKey } from '../../src/store/session-checkpoint.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

const header = { type: 'session', id: 'stream-session', cwd: '/test/project', timestamp: '2026-05-03T00:00:00Z' };
const message = (id: string, content: unknown, role = 'user') => ({
  type: 'message', id, parentId: null, timestamp: header.timestamp,
  message: { role, content, timestamp: 1 },
});

describe('streaming session parser and classification', () => {
  let dir: string;
  let db: DatabaseManager;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-stream-'));
    db = new DatabaseManager(path.join(dir, 'db'));
  });

  afterEach(() => {
    db.close();
    rmTestDirSync(dir);
  });

  function manager(file: string | undefined) {
    return {
      getHeader: () => header,
      getEntries: () => [],
      getSessionFile: () => file,
    };
  }

  it('streams a multi-megabyte record with bounded content and yields to timers', async () => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify(header),
      '{"type":"message","id":"media","timestamp":"t","message":{"role":"assistant","content":[{"type":"image","data":"'
        + 'a'.repeat(4 * 1024 * 1024)
        + '"},{"type":"text","text":"searchable after media"},{"type":"toolCall","name":"read","input":{"data":"'
        + 'b'.repeat(512 * 1024) + '"}}]}}',
    ].join('\n') + '\n');

    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      const result = await indexLiveSessionAsync(db, manager(file));
      assert.equal(result?.messagesIndexed, 1);
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks > 0, 'large scan must yield to timers');
    const row = db.getDb().prepare('SELECT content, tool_calls FROM messages WHERE id = ?').get('media') as { content: string; tool_calls: string };
    assert.equal(row.content, 'searchable after media');
    assert.deepEqual(JSON.parse(row.tool_calls), ['read']);
    assert.ok(!row.content.includes('a'.repeat(100)));
  });

  it('decodes split multibyte UTF-8 and retains bounded ends', () => {
    const file = path.join(dir, 'split.jsonl');
    const text = 'start-' + '\u00e9'.repeat(200000) + '-end';
    fs.writeFileSync(file, [
      JSON.stringify(header),
      JSON.stringify(message('m1', [{ type: 'text', text }])),
    ].join('\n') + '\n');
    const parsed = parseSessionFile(file);
    assert.ok(parsed);
    const content = parsed.messages[0].content;
    assert.ok(content.length <= 100 * 1024);
    assert.ok(content.startsWith('start-'));
    assert.ok(content.endsWith('-end'));
    assert.ok(!content.includes('\uFFFD'));
  });

  it('skips ignored blocks and tool payloads while keeping text and tool names', () => {
    const file = path.join(dir, 'ignored.jsonl');
    const entry = message('assistant-1', [
      { type: 'thinking', thinking: 'secret reasoning' },
      { type: 'text', text: 'visible summary' },
      { type: 'tool_result', content: [{ type: 'text', text: 'tool output payload' }] },
      { type: 'tool_use', name: 'bash', input: { command: 'x'.repeat(100000) } },
    ], 'assistant');
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(entry)].join('\n') + '\n');
    const parsed = parseSessionFile(file);
    assert.ok(parsed);
    assert.equal(parsed.messages[0].content, 'visible summary');
    assert.deepEqual(parsed.messages[0].toolCalls, ['bash']);
  });

  it('preserves leading whitespace in native string message content', async () => {
    const file = path.join(dir, 'whitespace.jsonl');
    const text = '    indented code\n  second line';
    fs.writeFileSync(file, [
      JSON.stringify(header),
      JSON.stringify({ type: 'message', id: 'ws', timestamp: 't', message: { role: 'user', content: text } }),
    ].join('\n') + '\n');
    assert.equal(parseSessionFile(file)?.messages[0].content, text);
    await indexLiveSessionAsync(db, manager(file));
    const row = db.getDb().prepare('SELECT content FROM messages WHERE id = ?').get('ws') as { content: string };
    assert.equal(row.content, text);
  });

  it('matches long configured custom types exactly without prefix aliasing', () => {
    const longType = 'configured-'.repeat(600);
    const file = path.join(dir, 'long-custom.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify(header),
      JSON.stringify({ type: 'custom_message', id: 'exact', timestamp: 't', customType: longType, content: 'matched long type' }),
      JSON.stringify({ type: 'custom_message', id: 'shorter', timestamp: 't', customType: longType.slice(0, 4096), content: 'prefix alias' }),
    ].join('\n') + '\n');
    assert.deepEqual(parseSessionFile(file, [longType])?.messages.map(m => m.id), ['exact']);

    const shortType = 'a'.repeat(4096);
    const aliasFile = path.join(dir, 'alias-custom.jsonl');
    fs.writeFileSync(aliasFile, [
      JSON.stringify(header),
      JSON.stringify({ type: 'custom_message', id: 'alias', timestamp: 't', customType: shortType + 'b', content: 'must not match' }),
      JSON.stringify({ type: 'custom_message', id: 'exact', timestamp: 't', customType: shortType, content: 'must match' }),
    ].join('\n') + '\n');
    assert.deepEqual(parseSessionFile(aliasFile, [shortType])?.messages.map(m => m.id), ['exact']);
  });

  it('does not alias distinct long message ids through truncation', async () => {
    const file = path.join(dir, 'long-ids.jsonl');
    const id1 = 'i'.repeat(5000) + '1';
    const id2 = 'i'.repeat(5000) + '2';
    fs.writeFileSync(file, [
      JSON.stringify(header),
      JSON.stringify(message(id1, 'first long id')),
      JSON.stringify(message(id2, 'second long id')),
    ].join('\n') + '\n');
    assert.deepEqual(parseSessionFile(file)?.messages.map(m => m.id), [id1, id2]);
    await indexLiveSessionAsync(db, manager(file));
    const ids = (db.getDb().prepare('SELECT id FROM messages ORDER BY id').all() as Array<{ id: string }>).map(r => r.id);
    assert.deepEqual(ids, [id1, id2]);
  });

  it('recovers messages before a session header without unbounded pending memory', async () => {
    const file = path.join(dir, 'pre-header.jsonl');
    const entries: string[] = [];
    for (let i = 0; i < 80; i++) entries.push(JSON.stringify(message(`pre-${i}`, `pre-header message ${i}`)));
    entries.push(JSON.stringify(header));
    entries.push(JSON.stringify(message('after', 'after header')));
    fs.writeFileSync(file, entries.join('\n') + '\n');
    const result = await indexLiveSessionAsync(db, manager(file));
    assert.equal(result?.messagesIndexed, 81);
    assert.equal(db.getStats().messages, 81);
  });

  it('closes file descriptors when an async scan is aborted mid-read', async () => {
    const file = path.join(dir, 'abort-fds.jsonl');
    fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('big', 'x'.repeat(2 * 1024 * 1024)))].join('\n') + '\n');
    const controller = new AbortController();
    const openSync = fs.openSync;
    const closeSync = fs.closeSync;
    const readSync = fs.readSync;
    const active = new Set<number>();
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      const fd = (openSync as Function)(...args) as number;
      active.add(fd);
      return fd;
    }) as typeof fs.openSync;
    fs.closeSync = ((...args: Parameters<typeof fs.closeSync>) => {
      active.delete(args[0]);
      return (closeSync as Function)(...args);
    }) as typeof fs.closeSync;
    fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
      const count = (readSync as Function)(...args) as number;
      if (count === 64 * 1024) controller.abort(new Error('abort after chunk'));
      return count;
    }) as typeof fs.readSync;
    try {
      await assert.rejects(() => indexLiveSessionAsync(db, manager(file), { signal: controller.signal }));
    } finally {
      fs.openSync = openSync;
      fs.closeSync = closeSync;
      fs.readSync = readSync;
    }
    assert.deepEqual([...active], []);
  });

  it('closes file descriptors when a sync batch write throws mid-scan', () => {
    const file = path.join(dir, 'sync-stage-fail.jsonl');
    const entries = [header];
    for (let i = 0; i < 70; i++) entries.push(message(`m${i}`, `message ${i}`));
    fs.writeFileSync(file, entries.map(JSON.stringify).join('\n') + '\n');
    const openSync = fs.openSync;
    const closeSync = fs.closeSync;
    const active = new Set<number>();
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      const fd = (openSync as Function)(...args) as number;
      active.add(fd);
      return fd;
    }) as typeof fs.openSync;
    fs.closeSync = ((...args: Parameters<typeof fs.closeSync>) => {
      active.delete(args[0]);
      return (closeSync as Function)(...args);
    }) as typeof fs.closeSync;
    const driver = db.getDb();
    const originalExec = driver.exec.bind(driver);
    driver.exec = (sql: string) => {
      if (sql.includes('CREATE TEMP TABLE')) throw new Error('stage table failure');
      originalExec(sql);
    };
    try {
      assert.throws(() => indexLiveSession(db, manager(file)), /stage table failure/);
    } finally {
      driver.exec = originalExec;
      fs.openSync = openSync;
      fs.closeSync = closeSync;
    }
    assert.deepEqual([...active], []);
  });

  it('does not index a partial trailing record until it is completed', async () => {
    const file = path.join(dir, 'partial.jsonl');
    const line = JSON.stringify(message('partial', 'eventually complete'));
    fs.writeFileSync(file, JSON.stringify(header) + '\n' + line.slice(0, -5));
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 0);
    assert.equal(db.getStats().messages, 0);
    fs.appendFileSync(file, line.slice(-5) + '\n');
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 1);
    assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 0);
    assert.equal(db.getStats().messages, 1);
  });

  describe('file classification and damaged sessions', () => {
    it('recovers a session whose complete first line is malformed', () => {
      const sessions = path.join(dir, 'sessions');
      const file = path.join(sessions, 'project', 'damaged.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, ['{half written', JSON.stringify(header), JSON.stringify(message('recovered', 'hello'))].join('\n') + '\n');
      assert.equal(classifySessionFile(file), 'damaged');
      const result = indexChangedSessions(db, sessions);
      assert.equal(result.sessionsIndexed, 1);
      assert.equal(result.messagesIndexed, 1);
      assert.deepEqual(result.errors, []);
    });

    it('recovers an oversized header fragment once the parser sees later lines', () => {
      const file = path.join(dir, 'oversized.jsonl');
      const huge = JSON.stringify({ type: 'meta', pad: 'x'.repeat(6000) });
      fs.writeFileSync(file, [huge, JSON.stringify(header), JSON.stringify(message('after', 'after oversized'))].join('\n') + '\n');
      assert.equal(classifySessionFile(file), 'damaged');
      assert.deepEqual(parseSessionFile(file)?.messages.map(m => m.id), ['after']);
    });

    it('keeps blank and non-session-first-line files as artifacts without failure records', () => {
      const sessions = path.join(dir, 'sessions');
      const proj = path.join(sessions, 'project');
      fs.mkdirSync(proj, { recursive: true });
      const files = {
        empty: '',
        blank: '\n  \n',
        transcript: JSON.stringify({ type: 'transcript', events: [] }) + '\n',
        array: '[1,2,3]\n',
      };
      for (const [name, body] of Object.entries(files)) {
        const file = path.join(proj, `${name}.jsonl`);
        fs.writeFileSync(file, body);
        assert.equal(classifySessionFile(file), 'non-session');
      }
      const result = indexChangedSessions(db, sessions);
      assert.equal(result.sessionsProcessed, 0);
      assert.equal(result.nonSessionSkipped, 4);
      assert.deepEqual(result.errors, []);
      for (const name of Object.keys(files)) {
        assert.equal(db.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(failureKey(path.join(proj, `${name}.jsonl`))), undefined);
      }
      touchBackfillTimestamp(db);
      assert.equal(needsBackfill(db, sessions), false);
    });

    it('records a clean damaged-file failure once and retries after change', () => {
      const sessions = path.join(dir, 'sessions');
      const file = path.join(sessions, 'project', 'bad.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"type":"session"}\n');
      assert.equal(classifySessionFile(file), 'damaged');

      assert.equal(needsBackfill(db, sessions), true);
      const first = indexChangedSessions(db, sessions);
      assert.equal(first.sessionsProcessed, 1);
      assert.equal(first.errors.length, 1);
      assert.match(first.errors[0], /^Failed to parse: /);
      assert.ok(db.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(failureKey(file)));
      touchBackfillTimestamp(db);
      assert.equal(needsBackfill(db, sessions), false);
      const second = indexChangedSessions(db, sessions);
      assert.equal(second.sessionsProcessed, 0);
      assert.deepEqual(second.errors, []);

      fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('repaired', 'recovered'))].join('\n') + '\n');
      const third = indexChangedSessions(db, sessions);
      assert.equal(third.sessionsIndexed, 1);
      assert.equal(third.messagesIndexed, 1);
      assert.equal(db.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(failureKey(file)), undefined);
      touchBackfillTimestamp(db);
      assert.equal(needsBackfill(db, sessions), false);
    });

    it('manual imports report clean parse failures and retry damaged candidates', () => {
      const sessions = path.join(dir, 'sessions');
      const file = path.join(sessions, 'project', 'broken.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"type":"session"}\n');
      const first = indexAllSessions(db, sessions);
      assert.equal(first.sessionsProcessed, 1);
      assert.equal(first.errors.length, 1);
      fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('manual', 'ok'))].join('\n') + '\n');
      const second = indexAllSessions(db, sessions);
      assert.equal(second.errors.length, 0);
      assert.equal(second.messagesIndexed, 1);
    });

    it('does not record failures or discard rows on read errors', async (t) => {
      if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
        t.skip('chmod read denial is not portable to this platform/user');
        return;
      }
      const file = path.join(dir, 'read-error.jsonl');
      fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(message('kept', 'keep me'))].join('\n') + '\n');
      assert.equal((await indexLiveSessionAsync(db, manager(file)))?.messagesIndexed, 1);
      fs.chmodSync(file, 0o000);
      try {
        await assert.rejects(() => indexLiveSessionAsync(db, manager(file)));
      } finally {
        fs.chmodSync(file, 0o644);
      }
      assert.equal(db.getStats().messages, 1);
      assert.equal(db.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(failureKey(file)), undefined);
    });
  });
});
