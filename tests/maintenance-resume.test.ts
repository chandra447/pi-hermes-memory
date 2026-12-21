import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import register from '../src/index.js';
import { DatabaseManager } from '../src/store/db.js';
import { indexAllSessions } from '../src/store/session-indexer.js';
import { rmTestDir } from './helpers/cleanup.js';

/** Each pane has an independent extension instance, module cache and SQLite handle. */
async function resumePane(root: string) {
  const notices: string[] = [];
  const ctx = {
    cwd: join(root, 'workspace'), hasUI: true,
    sessionManager: { getBranch: () => [], getSessionFile: () => undefined },
    ui: { notify: (message: string) => notices.push(message), setStatus() {} },
  };
  type Handler = (event: { reason: string }, context: typeof ctx) => Promise<void>;
  const handlers = new Map<string, Handler[]>();
  type Search = { name: string; execute(id: string, args: { query: string }, signal: undefined, update: undefined, context: typeof ctx): Promise<{ details: { partialCoverage?: boolean; count?: number } }> };
  let search!: Search;
  // Exercise the production extension boundary with just the Pi hooks used by this session.
  const host = {
    on(name: string, handle: Handler) { const list = handlers.get(name) ?? []; list.push(handle); handlers.set(name, list); },
    registerTool(tool: Search) { if (tool.name === 'session_search') search = tool; },
    registerCommand() {},
  } as unknown as Parameters<typeof register>[0];
  register(host);
  const start = once(process, 'message');
  process.send?.('ready');
  await start;
  try {
    for (const handler of handlers.get('session_start') ?? []) await handler({ reason: 'resume' }, ctx);
    const deadline = performance.now() + 30000;
    for (;;) {
      const result = await search.execute('search', { query: 'resumeneedle' }, undefined, undefined, ctx);
      if (!result.details.partialCoverage) {
        assert.equal(result.details.count, 2, 'both messages must be visible exactly once after catch-up');
        break;
      }
      assert.ok(performance.now() < deadline, 'history did not drain');
      await delay(25);
    }
  } finally {
    for (const handler of handlers.get('session_shutdown') ?? []) await handler({ reason: 'quit' }, ctx);
  }
  for (const notice of notices) console.log(notice);
}

if (process.send && process.argv[2] === 'resume-pane') {
  await resumePane(process.env.PI_CODING_AGENT_DIR!);
} else {
  it('shares one changed file among simultaneous resumes with 396 unchanged sessions', { timeout: 90000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'pi-resume-'));
    t.after(() => rmTestDir(root));
    const dir = join(root, 'sessions', 'workspace');
    const cwd = join(root, 'workspace');
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(cwd, '.git'), { recursive: true });
    writeFileSync(join(root, 'hermes-memory-config.json'), JSON.stringify({
      skillsEnabled: false, reviewEnabled: false, correctionDetection: false, flushOnShutdown: false, flushOnCompact: false,
      sessionRetentionDays: 30,
    }));
    function session(id: string, text: string) {
      const timestamp = new Date().toISOString();
      const entries = [{ type: 'session', id, cwd, timestamp }, ...['user', 'assistant'].map(role => ({
        type: 'message', id: `${id}-${role}`, timestamp, parentId: role === 'user' ? null : `${id}-user`,
        message: { role, timestamp: Date.now(), content: [{ type: 'text', text }] },
      }))];
      writeFileSync(join(dir, `${id}.jsonl`), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    }
    for (let n = 0; n < 396; n++) session(`warm-${n}`, 'already indexed');
    const db = new DatabaseManager(join(root, 'pi-hermes-memory'));
    try {
      assert.equal(indexAllSessions(db, join(root, 'sessions')).sessionsIndexed, 396);
    } finally { db.close(); }
    session('pending', 'resumeneedle');
    const panes = Array.from({ length: 4 }, () => {
      const child = fork(import.meta.filename, ['resume-pane'], {
        execArgv: process.versions.bun ? [] : ['--import', 'tsx'], silent: true, timeout: 60000,
        env: { ...process.env, PI_CODING_AGENT_DIR: root, PI_CODING_AGENT_SESSION_DIR: join(root, 'sessions') },
      });
      let log = '';
      child.stdout?.on('data', chunk => { log += chunk; });
      child.stderr?.on('data', chunk => { log += chunk; });
      const closed = once(child, 'close').then(([code]) => ({ code, log }));
      const ready = Promise.race([once(child, 'message'), closed.then(() => ['exited'])]);
      return { child, ready, closed };
    });
    try {
      for (const pane of panes) {
        const [message] = await pane.ready;
        if (message !== 'ready') assert.fail((await pane.closed).log);
      }
      for (const pane of panes) pane.child.send('resume');
      const results = await Promise.all(panes.map(pane => pane.closed));
      for (const { code, log } of results) {
        assert.equal(code, 0, log);
        assert.doesNotMatch(log, /backfill failed|database is locked|0 indexed, 397 skipped|another session holds the lock/i);
      }
      const log = results.map(result => result.log).join('\n');
      assert.equal(log.match(/Session backfill complete:/g)?.length, 1, log);
      assert.match(log, /1 indexed, 396 skipped, 2 messages/);
    } finally {
      for (const { child } of panes) if (child.exitCode === null && !child.signalCode) child.kill();
      await Promise.allSettled(panes.map(pane => pane.closed));
    }
  });
}
