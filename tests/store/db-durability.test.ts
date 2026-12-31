import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { SqliteDatabase } from '#sqlite';
import { ENTRY_DELIMITER } from '../../src/constants.js';
import { syncMarkdownMemoriesToSqlite } from '../../src/handlers/sync-markdown-memories.js';
import { AtomicLockCoordinator } from '../../src/store/atomic-lock-coordinator.js';
import { DatabaseManager } from '../../src/store/db.js';
import { MemoryStore } from '../../src/store/memory-store.js';
import { indexChangedSessionsAsync } from '../../src/store/session-indexer.js';
import { searchSessions } from '../../src/store/session-search.js';
import { recordSearchHits, searchMemories } from '../../src/store/sqlite-memory-store.js';
import { enableWriteAheadLog } from '../../src/store/sqlite/write-ahead-log.js';
import { registerMemoryTool } from '../../src/tools/memory-tool.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

const NORMAL = 1;

describe('SQLite durability', () => {
  const testRuntimeExecutable = process.versions.bun ? 'node' : process.execPath;
  let root: string;
  let memoryDir: string;
  let dbPath: string;
  let manager: DatabaseManager;

  function openManager(dir = memoryDir): DatabaseManager {
    const opened = new DatabaseManager(dir);
    opened.setQuickCheckOnOpen(false);
    return opened;
  }

  function syncLevel(db: SqliteDatabase): unknown {
    return db.pragma('synchronous', { simple: true });
  }

  /** Keep the current database, let `change` commit more, then put the kept copy back. */
  async function loseCommitsOf(change: () => Promise<unknown> | unknown): Promise<void> {
    const kept = path.join(root, 'kept.db');
    manager.close();
    fs.copyFileSync(dbPath, kept);
    manager = openManager();
    await change();
    manager.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
    fs.copyFileSync(kept, dbPath);
    manager = openManager();
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'db-durability-')));
    memoryDir = path.join(root, 'pi-hermes-memory');
    dbPath = path.join(memoryDir, 'sessions.db');
    fs.mkdirSync(memoryDir);
    manager = openManager();
  });

  afterEach(() => {
    manager.close();
    rmTestDirSync(root);
  });

  describe('sync level', () => {
    it('is NORMAL on an open session database', () => {
      const db = manager.getDb();
      assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
      assert.equal(syncLevel(db), NORMAL);
    });

    it('is NORMAL on the connection that holds a lease', () => {
      const coordinator = new AtomicLockCoordinator(path.join(root, 'locks.sqlite'), { incarnation: 'self' });
      const lease = coordinator.tryAcquire('key', { staleMs: 10_000 });
      assert.ok(lease);
      const db = (coordinator as unknown as { cachedDb: SqliteDatabase }).cachedDb;
      assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
      assert.equal(syncLevel(db), NORMAL);
      lease.release();
    });

    it('is NORMAL again after corruption recovery', () => {
      manager.getDb();
      manager.close();
      fs.writeFileSync(dbPath, 'not a database');
      const db = manager.getDb();
      assert.ok(manager.getLastRecovery());
      assert.equal(syncLevel(db), NORMAL);
    });

    it('is not lowered when the storage refuses write-ahead logging', () => {
      const statements: string[] = [];
      enableWriteAheadLog({
        pragma: (query: string) => { statements.push(query); return 'delete'; },
        exec: (sql: string) => { statements.push(sql); },
      });
      assert.equal(statements.length, 1);
      assert.doesNotMatch(statements.join('\n'), /synchronous/i);
    });
  });

  describe('crashes', () => {
    it('keeps a commit when the process is killed before it closes the database', () => {
      const moduleUrl = new URL('../../src/store/db.ts', import.meta.url).href;
      const child = spawnSync(testRuntimeExecutable, ['--import', 'tsx', '--input-type=module', '-e', `
        import fs from 'node:fs';
        import { DatabaseManager } from ${JSON.stringify(moduleUrl)};
        const db = new DatabaseManager(${JSON.stringify(memoryDir)}).getDb();
        db.prepare('INSERT INTO extension_metadata (key, value) VALUES (?, ?)').run('killed', 'kept');
        fs.writeSync(1, 'committed');
        process.kill(process.pid, 'SIGKILL');
      `], { encoding: 'utf-8' });
      assert.equal(child.stdout, 'committed', child.stderr);
      assert.ok(fs.statSync(`${dbPath}-wal`).size > 0, 'the child must die with commits still in the log');

      const row = manager.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get('killed');
      assert.deepEqual(row, { value: 'kept' });
    });

    it('opens at an earlier commit when the end of the log is lost', () => {
      const commits = 40;
      manager.getDb();
      manager.close(); // Moves the schema out of the log.
      const insert = manager.getDb().prepare('INSERT INTO extension_metadata (key, value) VALUES (?, ?)');
      for (let i = 0; i < commits; i++) insert.run(`commit-${String(i).padStart(2, '0')}`, 'x'.repeat(500));
      const logSize = fs.statSync(`${dbPath}-wal`).size;

      const survivors = [0, 0.25, 0.5, 0.75, 0.99, 1].map((share) => {
        const dir = path.join(root, `cut-${share}`);
        fs.mkdirSync(dir);
        fs.copyFileSync(dbPath, path.join(dir, 'sessions.db'));
        fs.copyFileSync(`${dbPath}-wal`, path.join(dir, 'sessions.db-wal'));
        fs.truncateSync(path.join(dir, 'sessions.db-wal'), Math.floor(logSize * share));
        const cut = openManager(dir);
        try {
          const db = cut.getDb();
          assert.equal(cut.getLastRecovery(), null);
          assert.equal(db.pragma('quick_check', { simple: true }), 'ok');
          const keys = (db.prepare("SELECT key FROM extension_metadata WHERE key LIKE 'commit-%' ORDER BY key").all() as Array<{ key: string }>)
            .map(({ key }) => key);
          assert.deepEqual(keys, keys.map((_, i) => `commit-${String(i).padStart(2, '0')}`));
          return keys.length;
        } finally {
          cut.close();
        }
      });

      assert.equal(survivors[0], 0);
      assert.equal(survivors.at(-1), commits);
      assert.ok(survivors.some((count) => count > 0 && count < commits), `no partial log: ${survivors}`);
      assert.deepEqual(survivors, [...survivors].sort((a, b) => a - b));
    });
  });

  describe('repair after lost commits', () => {
    const projectDir = (name: string) => path.join(root, 'projects-memory', name);

    function writeMemories(dir: string, entries: string[], file = 'MEMORY.md'): void {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, file),
        entries.map((entry) => `${entry} <!-- created=2026-05-03, last=2026-05-03 -->`).join(ENTRY_DELIMITER),
      );
    }

    const sync = (onlyProjects?: string[]) =>
      syncMarkdownMemoriesToSqlite(manager, memoryDir, 'projects-memory', root, { onlyProjects });
    const found = (query: string) => searchMemories(manager, query).map(({ content }) => content);

    it('restores additions and deletions in the global files and the current project', async () => {
      const scopes = [
        { dir: memoryDir, file: 'MEMORY.md', name: 'globalnote' },
        { dir: memoryDir, file: 'USER.md', name: 'usernote' },
        { dir: memoryDir, file: 'failures.md', name: 'failurenote' },
        { dir: projectDir('current'), file: 'MEMORY.md', name: 'projectnote' },
      ];
      for (const { dir, file, name } of scopes) writeMemories(dir, [`${name}deleted`], file);
      await sync(['current']);
      await loseCommitsOf(() => {
        for (const { dir, file, name } of scopes) writeMemories(dir, [`${name}added`], file);
        return sync(['current']);
      });
      for (const { name } of scopes) assert.deepEqual(found(`${name}deleted`), [`${name}deleted`]);

      await sync(['current']);

      for (const { name } of scopes) {
        assert.deepEqual(found(`${name}added`), [`${name}added`]);
        assert.deepEqual(found(`${name}deleted`), []);
      }
    });

    async function loseOtherProjectChange(): Promise<void> {
      writeMemories(projectDir('current'), ['currentnote']);
      writeMemories(projectDir('other'), ['othernotedeleted']);
      await sync();
      await loseCommitsOf(() => {
        writeMemories(projectDir('other'), ['othernoteadded']);
        return sync();
      });
      await sync(['current']);
      assert.deepEqual(found('othernotedeleted'), ['othernotedeleted']);
      assert.deepEqual(found('othernoteadded'), []);
    }

    function assertOtherProjectRepaired(): void {
      assert.deepEqual(found('othernotedeleted'), []);
      assert.deepEqual(found('othernoteadded'), ['othernoteadded']);
    }

    it('leaves another project outdated until Pi starts in it', async () => {
      await loseOtherProjectChange();
      await sync(['other']);
      assertOtherProjectRepaired();
    });

    it('leaves another project outdated until a full sync runs', async () => {
      await loseOtherProjectChange();
      await sync();
      assertOtherProjectRepaired();
    });

    it('leaves another project outdated until a memory tool writes to it', async () => {
      await loseOtherProjectChange();
      type Tool = { name: string; execute: (id: string, params: unknown) => Promise<{ details: { success: boolean } }> };
      const tools = new Map<string, Tool>();
      const pi = { registerTool: (tool: Tool) => { tools.set(tool.name, tool); } };
      const config = { memoryMode: 'policy-only', memoryCharLimit: 5000, userCharLimit: 5000 };
      const global = new MemoryStore({ ...config, memoryDir } as never);
      const other = new MemoryStore({ ...config, memoryDir: projectDir('other') } as never);
      await global.loadFromDisk();
      await other.loadFromDisk();
      registerMemoryTool(pi as never, global, other, manager, 'other');

      const result = await tools.get('memory_add')!.execute('call', { target: 'project', content: 'unrelatednote' });

      assert.equal(result.details.success, true);
      assertOtherProjectRepaired();
    });

    it('keeps the older recall counts and dates', async () => {
      writeMemories(memoryDir, ['countednote']);
      await sync([]);
      const id = searchMemories(manager, 'countednote')[0]!.id;
      const recall = () => manager.getDb().prepare('SELECT hit_count, last_hit_at FROM memories WHERE id = ?').get(id);
      const older = { hit_count: 1, last_hit_at: '2026-05-01' };
      manager.getDb().prepare('UPDATE memories SET hit_count = ?, last_hit_at = ? WHERE id = ?')
        .run(older.hit_count, older.last_hit_at, id);
      await loseCommitsOf(() => {
        recordSearchHits(manager, [id]);
        const newer = recall();
        assert.equal(newer.hit_count, 2);
        assert.notEqual(newer.last_hit_at, older.last_hit_at);
      });

      await sync([]);

      assert.deepEqual(recall(), older);
    });

    it('indexes a session again when its import was lost', async () => {
      const sessionsDir = path.join(root, 'sessions');
      const importSessions = () => indexChangedSessionsAsync(manager, sessionsDir);
      const matches = () => searchSessions(manager, 'durablephrase').length;
      fs.mkdirSync(path.join(sessionsDir, 'project-a'), { recursive: true });
      fs.writeFileSync(path.join(sessionsDir, 'project-a', 's1.jsonl'), [
        { type: 'session', id: 's1', timestamp: '2026-05-03T00:00:00Z', cwd: '/work/project-a' },
        {
          type: 'message', id: 'm1', parentId: null, timestamp: '2026-05-03T00:01:00Z',
          message: { role: 'user', content: [{ type: 'text', text: 'durablephrase' }], timestamp: 1 },
        },
      ].map((line) => JSON.stringify(line)).join('\n'));
      manager.getDb();
      await loseCommitsOf(async () => {
        await importSessions();
        assert.equal(matches(), 1);
      });
      assert.equal(matches(), 0);

      await importSessions();

      assert.equal(matches(), 1);
    });
  });
});
