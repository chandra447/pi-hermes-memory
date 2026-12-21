import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseManager } from '../../src/store/db.js';
import { registerIndexSessionsCommand } from '../../src/handlers/index-sessions.js';
import type { MemoryConfig } from '../../src/types.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

const CONFIG = {
  sessionRetentionDays: 0,
  sessionIndexExclude: [],
  userMessageCustomTypes: [],
} as unknown as MemoryConfig;

function writeSession(sessionsDir: string, id: string): void {
  const dir = path.join(sessionsDir, 'project-a');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), [
    JSON.stringify({ type: 'session', id, timestamp: '2026-05-03T00:00:00Z', cwd: '/work/project-a' }),
    JSON.stringify({
      type: 'message',
      id: `${id}-m1`,
      timestamp: '2026-05-03T00:01:00Z',
      message: { role: 'user', content: [{ type: 'text', text: 'manual import content' }] },
    }),
  ].join('\n'));
}

describe('memory-index-sessions command', () => {
  let tmpDir: string;
  let sessionsDir: string;
  let dbManager: DatabaseManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'index-sessions-command-'));
    sessionsDir = path.join(tmpDir, 'sessions');
    dbManager = new DatabaseManager(path.join(tmpDir, 'memory'));
  });

  afterEach(() => {
    dbManager.close();
    rmTestDirSync(tmpDir);
  });

  it('borrows the shared database handle, imports sessions, and reports totals', async () => {
    writeSession(sessionsDir, 'manual-1');
    let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
    registerIndexSessionsCommand({
      registerCommand: (_name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        command = options;
      },
    } as never, CONFIG, {
      dbManager,
      sessionsDir,
      progressIntervalMs: 0,
      onProgress: () => {},
    });
    const notifications: Array<{ message: string; level?: string }> = [];
    const ctx = {
      ui: {
        notify: (message: string, level?: string) => notifications.push({ message, level }),
      },
    };

    await command!.handler('', ctx);

    assert.equal(notifications[0]?.message, '🔍 Scanning session directories...');
    assert.match(notifications[1]?.message ?? '', /Found 1 session files across 1 projects/);
    assert.match(notifications[1]?.message ?? '', /Indexing\.\.\./);
    const final = notifications.at(-1);
    assert.ok(final);
    assert.match(final!.message, /Session indexing complete/);
    assert.match(final!.message, /Sessions processed: 1/);
    assert.match(final!.message, /Sessions indexed: 1/);
    assert.match(final!.message, /Messages indexed: 1/);
    assert.equal(dbManager.getStats().sessions, 1, 'borrowed database handle must remain open');
    assert.equal(dbManager.getStats().messages, 1);
  });

  it('reports file, non-session and project counts from one discovery scan', async () => {
    writeSession(sessionsDir, 'manual-1');
    writeSession(path.join(tmpDir, 'sessions-other'), 'manual-2');
    const secondProject = path.join(sessionsDir, 'project-b');
    fs.mkdirSync(secondProject, { recursive: true });
    fs.writeFileSync(path.join(secondProject, 'manual-2.jsonl'), fs.readFileSync(path.join(tmpDir, 'sessions-other', 'project-a', 'manual-2.jsonl')));
    fs.writeFileSync(path.join(secondProject, 'artifact.jsonl'), JSON.stringify({ type: 'transcript' }) + '\n');

    let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
    registerIndexSessionsCommand({
      registerCommand: (_name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        command = options;
      },
    } as never, CONFIG, { dbManager, sessionsDir });
    const notifications: string[] = [];
    await command!.handler('', { ui: { notify: (message: string) => notifications.push(message) } });

    assert.match(notifications[1] ?? '', /Found 2 session files across 2 projects \(1 non-session files will be skipped\)/);
    assert.match(notifications.at(-1) ?? '', /Sessions indexed: 2/);
  });

  it('retains full-import semantics for already indexed files', async () => {
    writeSession(sessionsDir, 'manual-1');
    const run = async (): Promise<string[]> => {
      let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
      registerIndexSessionsCommand({
        registerCommand: (_name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
          command = options;
        },
      } as never, CONFIG, { dbManager, sessionsDir });
      const notifications: string[] = [];
      await command!.handler('', { ui: { notify: (message: string) => notifications.push(message) } });
      return notifications;
    };

    await run();
    const second = await run();
    const final = second.at(-1)!;
    assert.match(final, /Sessions processed: 1/);
    assert.match(final, /Sessions skipped \(already indexed\): 1/);
    assert.match(final, /Sessions indexed: 0/);
  });

  it('clears manual progress after a partial parse failure', async () => {
    const damaged = path.join(sessionsDir, 'project-a', 'damaged.jsonl');
    fs.mkdirSync(path.dirname(damaged), { recursive: true });
    fs.writeFileSync(damaged, '{"type":"session"}\n');
    let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
    const progress: unknown[] = [];
    registerIndexSessionsCommand({
      registerCommand: (_name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        command = options;
      },
    } as never, CONFIG, {
      dbManager,
      sessionsDir,
      progressIntervalMs: 0,
      onProgress: (item) => progress.push(item),
    });
    const notifications: string[] = [];
    await command!.handler('', { ui: { notify: (message: string) => notifications.push(message) } });

    assert.deepEqual(progress.at(-1), { phase: 'idle', done: 0 });
    assert.match(notifications.at(-1) ?? '', /Errors \(1\)/);
  });

  it('clears manual progress when the explicit import is aborted', async () => {
    writeSession(sessionsDir, 'manual-1');
    const controller = new AbortController();
    controller.abort();
    let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
    const progress: unknown[] = [];
    registerIndexSessionsCommand({
      registerCommand: (_name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        command = options;
      },
    } as never, CONFIG, {
      dbManager,
      sessionsDir,
      signal: controller.signal,
      onProgress: (item) => progress.push(item),
    });
    const notifications: string[] = [];
    await command!.handler('', { ui: { notify: (message: string) => notifications.push(message) } });

    assert.deepEqual(progress.at(-1), { phase: 'idle', done: 0 });
    assert.match(notifications.at(-1) ?? '', /Scanning session directories/);
  });

  it('clears manual progress when the command fails', async () => {
    let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
    const progress: unknown[] = [];
    registerIndexSessionsCommand({
      registerCommand: (_name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        command = options;
      },
    } as never, CONFIG, {
      dbManager,
      sessionsDir,
      onProgress: (item) => progress.push(item),
    });
    const originalGetDb = dbManager.getDb.bind(dbManager);
    dbManager.getDb = () => { throw new Error('forced storage failure'); };
    const notifications: Array<{ message: string; level?: string }> = [];
    try {
      await command!.handler('', { ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) } });
    } finally {
      dbManager.getDb = originalGetDb;
    }

    assert.deepEqual(progress.at(-1), { phase: 'idle', done: 0 });
    assert.match(notifications.at(-1)?.message ?? '', /Session indexing failed: forced storage failure/);
  });
});
