import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseManager } from '../../src/store/db.js';
import { discoverSessionHistory } from '../../src/store/session-discovery.js';
import { indexAllSessions, touchBackfillTimestamp } from '../../src/store/session-indexer.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

function writeSession(sessionsDir: string, projectDir: string, id: string, text = `hello ${id}`): string {
  const dir = path.join(sessionsDir, projectDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'session', id, timestamp: '2026-05-03T00:00:00Z', cwd: `/work/${projectDir}` }),
    JSON.stringify({
      type: 'message',
      id: `${id}-m1`,
      timestamp: '2026-05-03T00:01:00Z',
      message: { role: 'user', content: [{ type: 'text', text }] },
    }),
  ].join('\n'));
  return file;
}

describe('asynchronous session discovery', () => {
  let tmpDir: string;
  let sessionsDir: string;
  let dbManager: DatabaseManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-discovery-'));
    sessionsDir = path.join(tmpDir, 'sessions');
    dbManager = new DatabaseManager(path.join(tmpDir, 'memory'));
  });

  afterEach(() => {
    dbManager.close();
    rmTestDirSync(tmpDir);
  });

  it('scans the active project first and wins equal-mtime priority', async () => {
    const active = writeSession(sessionsDir, 'zeta-active', 'active');
    const other = writeSession(sessionsDir, 'alpha-other', 'other');
    const sameTime = new Date('2026-05-03T00:00:00Z');
    fs.utimesSync(active, sameTime, sameTime);
    fs.utimesSync(other, sameTime, sameTime);

    const discovery = await discoverSessionHistory(dbManager, sessionsDir, {
      activeProjectDir: 'zeta-active',
    });

    assert.equal(discovery.candidates.length, 2);
    assert.equal(discovery.candidates[0]!.path, active);
    assert.equal(discovery.candidates[0]!.priority, 0);
    assert.equal(discovery.candidates[1]!.path, other);
  });

  it('sorts candidates newest first and skips non-session files and excluded dirs', async () => {
    const older = writeSession(sessionsDir, 'project-a', 'older');
    const newer = writeSession(sessionsDir, 'project-a', 'newer');
    const excluded = writeSession(sessionsDir, 'artifacts-1', 'hidden');
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(older, oldTime, oldTime);
    fs.utimesSync(excluded, oldTime, oldTime);
    const artifact = path.join(sessionsDir, 'project-a', 'artifact.jsonl');
    fs.writeFileSync(artifact, JSON.stringify({ type: 'transcript', entries: [] }) + '\n');
    fs.mkdirSync(path.join(sessionsDir, 'ignored-dir'), { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, 'ignored-dir', 'notes.txt'), 'not sqlite');

    const discovery = await discoverSessionHistory(dbManager, sessionsDir, {
      excludeDirs: ['artifacts-*'],
    });

    assert.deepEqual(discovery.candidates.map((candidate) => candidate.path), [newer, older]);
    assert.equal(discovery.nonSessionSkipped, 1);
    assert.equal(discovery.errors.length, 0);

    const explicit = await discoverSessionHistory(dbManager, sessionsDir, {
      projectDir: 'artifacts-1',
      excludeDirs: ['artifacts-*'],
    });
    assert.deepEqual(explicit.candidates.map((candidate) => candidate.path), [excluded]);
  });

  it('applies retention and manual mode inclusion of stored or damaged files', async () => {
    const current = writeSession(sessionsDir, 'project-a', 'current');
    const expired = writeSession(sessionsDir, 'project-a', 'expired');
    const old = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(expired, old, old);
    fs.utimesSync(current, new Date(), new Date());
    const damaged = path.join(sessionsDir, 'project-a', 'damaged.jsonl');
    fs.writeFileSync(damaged, '{"type":"session"}\n');
    const cutoff = Date.parse('2026-03-01T00:00:00Z');

    const first = await discoverSessionHistory(dbManager, sessionsDir, { retentionCutoffMs: cutoff });
    assert.deepEqual(first.candidates.map((candidate) => candidate.path).sort(), [current, damaged].sort());
    assert.equal(first.expiredSkipped, 1);

    indexAllSessions(dbManager, sessionsDir, undefined, cutoff);
    touchBackfillTimestamp(dbManager);
    const afterIndex = await discoverSessionHistory(dbManager, sessionsDir, { retentionCutoffMs: cutoff });
    assert.equal(afterIndex.candidates.length, 0);
    assert.equal(afterIndex.sessionsSkipped, 1);
    assert.equal(afterIndex.nonSessionSkipped, 0);

    const manual = await discoverSessionHistory(dbManager, sessionsDir, {
      retentionCutoffMs: cutoff,
      mode: 'manual',
    });
    assert.deepEqual(manual.candidates.map((candidate) => candidate.path).sort(), [current, damaged].sort());
  });

  it('keeps stored metadata short-circuit free of file sniffing', async () => {
    const file = writeSession(sessionsDir, 'project-a', 'corrupt');
    indexAllSessions(dbManager, sessionsDir);
    fs.writeFileSync(file, 'x'.repeat(fs.statSync(file).size));
    const stat = fs.statSync(file);
    dbManager.getDb().prepare('UPDATE session_files SET size = ?, mtime_ms = ? WHERE path = ?')
      .run(stat.size, Math.trunc(stat.mtimeMs), file);

    const discovery = await discoverSessionHistory(dbManager, sessionsDir);
    assert.equal(discovery.candidates.length, 0);
    assert.equal(discovery.sessionsSkipped, 1);
    assert.equal(discovery.errors.length, 0);
  });

  it('returns no files for a missing sessions directory without errors', async () => {
    const discovery = await discoverSessionHistory(dbManager, path.join(tmpDir, 'missing'));
    assert.deepEqual(discovery.candidates, []);
    assert.equal(discovery.filesSeen, 0);
    assert.equal(discovery.errors.length, 0);
  });

  it('yields on skipped paths so foreground timers stay responsive', { timeout: 15000 }, async () => {
    const project = path.join(sessionsDir, 'project-a');
    fs.mkdirSync(project, { recursive: true });
    for (let index = 0; index < 1000; index++) {
      fs.writeFileSync(path.join(project, `artifact-${index}.jsonl`), '');
    }
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    try {
      const discovery = await discoverSessionHistory(dbManager, sessionsDir, {
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(discovery.filesSeen, 1000);
      assert.equal(discovery.nonSessionSkipped, 1000);
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks > 0, 'foreground timer should tick during skipped-file discovery');
  });
});
