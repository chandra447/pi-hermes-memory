import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseManager } from '../../src/store/db.js';
import { indexSession } from '../../src/store/session-indexer.js';
import { searchSessions } from '../../src/store/session-search.js';
import { SESSION_HISTORY_RUN_KEY, readSessionHistoryProgress } from '../../src/store/session-history-owner.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Windows CI disks can stall for seconds; a full import took up to 28 s there. A real hang still fails.
const IMPORT_TIMEOUT_MS = 60_000;
const WORKER = path.join(REPO_ROOT, 'tests', 'helpers', 'session-backfill-worker.ts');

interface ProgressEvent {
  phase: string;
  done: number;
  total?: number;
  reason?: string;
  remote?: boolean;
}

interface WorkerEvent {
  type: string;
  pid: number;
  progress?: ProgressEvent;
  message?: string;
  level?: string;
  status?: string;
  result?: {
    sessionsProcessed: number;
    sessionsIndexed: number;
    sessionsSkipped: number;
    messagesIndexed: number;
    errors: string[];
  };
  stats?: { sessions: number; messages: number; memories: number };
  notifications?: Array<{ message: string; level: string }>;
  finalProgress?: ProgressEvent | null;
}

class WorkerProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly events: WorkerEvent[] = [];
  readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly emitter = new EventEmitter();
  private buffer = '';
  stderr = '';

  constructor(config: Record<string, unknown>) {
    this.child = spawn(process.execPath, ['--import', 'tsx', WORKER, JSON.stringify(config)], {
      cwd: REPO_ROOT,
      env: { ...process.env, PI_TIMING: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const newline = this.buffer.indexOf('\n');
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (!line) continue;
        try {
          const event = JSON.parse(line) as WorkerEvent;
          this.events.push(event);
          this.emitter.emit('event', event);
        } catch {
          this.events.push({ type: 'raw', pid: this.child.pid ?? 0, message: line });
        }
      }
    });
    this.child.stderr.on('data', (chunk: string) => { this.stderr += chunk; });
    this.exitPromise = new Promise((resolve) => {
      this.child.once('close', (code, signal) => resolve({ code, signal }));
    });
  }

  get pid(): number {
    return this.child.pid ?? 0;
  }

  waitFor(predicate: (event: WorkerEvent) => boolean, timeoutMs = 20_000): Promise<WorkerEvent> {
    const found = this.events.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.emitter.off('event', listener);
        reject(new Error(`Timed out waiting for worker ${this.pid}. last event=${JSON.stringify(this.events.at(-1))} stderr=${this.stderr}`));
      }, timeoutMs);
      const listener = (event: WorkerEvent) => {
        if (!predicate(event)) return;
        clearTimeout(timer);
        this.emitter.off('event', listener);
        resolve(event);
      };
      this.emitter.on('event', listener);
    });
  }

  async start(): Promise<void> {
    this.child.stdin.write('\n');
    this.child.stdin.end();
  }

  async kill(signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    try { this.child.kill(signal); } catch { /* already gone */ }
    await withTimeout(this.exitPromise, 2_000, { code: null, signal: null });
  }
}

function writeJsonlSession(sessionsDir: string, projectDir: string, sessionId: string, text = `message-${sessionId}`): string {
  const projDir = path.join(sessionsDir, projectDir);
  fs.mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'session', id: sessionId, timestamp: '2026-05-03T00:00:00Z', cwd: `/work/${projectDir}` }),
    JSON.stringify({
      type: 'message',
      id: `${sessionId}-m1`,
      parentId: null,
      timestamp: '2026-05-03T00:01:00Z',
      message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() },
    }),
  ].join('\n'));
  return file;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 20_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), timeoutMs);
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, () => {
      clearTimeout(timer);
      resolve(fallback);
    });
  });
}

function readRunRecord(memoryDir: string): { generation: string; phase: string; done: number; scopeFingerprint: string } | null {
  if (!fs.existsSync(path.join(memoryDir, 'sessions.db'))) return null;
  const manager = new DatabaseManager(memoryDir);
  try {
    const row = manager.getDb().prepare('SELECT value FROM extension_metadata WHERE key = ?').get(SESSION_HISTORY_RUN_KEY) as { value: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.value) as { generation: string; phase: string; done: number; scopeFingerprint: string };
  } finally {
    manager.close();
  }
}

describe('session backfill across processes', () => {
  let tmpDir: string;
  let sessionsDir: string;
  let memoryDir: string;
  const workers: WorkerProcess[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-backfill-process-'));
    sessionsDir = path.join(tmpDir, 'sessions');
    memoryDir = path.join(tmpDir, 'memory');
  });

  afterEach(async () => {
    for (const worker of workers) {
      try { worker.child.kill('SIGCONT'); } catch { /* not stopped */ }
      try { worker.child.kill('SIGKILL'); } catch { /* already exited */ }
    }
    await Promise.allSettled(workers.map((worker) => worker.exitPromise));
    workers.length = 0;
    rmTestDirSync(tmpDir);
  });

  function spawnWorker(config: Record<string, unknown>): WorkerProcess {
    const worker = new WorkerProcess({
      sessionsDir,
      memoryDir,
      leaseStaleMs: 5_000,
      leaseHeartbeatMs: 500,
      pollIntervalMs: 20,
      progressIntervalMs: 20,
      ...config,
    });
    workers.push(worker);
    return worker;
  }

  it('five concurrent cold starts elect one owner and stay quiet on followers', { timeout: 90_000 }, async () => {
    for (let index = 0; index < 200; index++) {
      writeJsonlSession(sessionsDir, 'project-a', `session-${index}`, `history-${index}`);
    }
    const configs = { batchYieldMs: 100, maxFilesPerBatch: 50 };
    const starts = Array.from({ length: 5 }, () => spawnWorker(configs));
    await Promise.all(starts.map((worker) => worker.waitFor((event) => event.type === 'ready')));
    await Promise.all(starts.map((worker) => worker.start()));
    const done = await Promise.all(starts.map((worker) => worker.waitFor((event) => event.type === 'done', IMPORT_TIMEOUT_MS)));

    for (const result of done) {
      assert.equal(result.status, 'settled', JSON.stringify(result));
    }
    const notifications = done.flatMap((result) => result.notifications ?? []);
    assert.equal(notifications.length, 1, `only the owner notifies: ${JSON.stringify(notifications)}`);
    assert.match(notifications[0]!.message, /Session backfill complete/);

    const remote = starts.some((worker) => worker.events.some(
      (event) => event.type === 'progress' && event.progress?.remote === true,
    ));
    assert.equal(remote, true, 'followers observe the live owner progress remotely');
    const localDiscoverers = starts.filter((worker) => worker.events.some(
      (event) => event.type === 'progress' && event.progress?.phase === 'discovering' && event.progress?.remote !== true,
    ));
    assert.equal(localDiscoverers.length, 1, 'each process enumerates at most once or reuses the owner result');

    const manager = new DatabaseManager(memoryDir);
    try {
      assert.deepEqual(manager.getStats().sessions, 200);
      assert.equal(manager.getStats().messages, 200);
      const files = manager.getDb().prepare('SELECT COUNT(*) AS count FROM session_files').get() as { count: number };
      assert.equal(files.count, 200);
    } finally {
      manager.close();
    }
  });

  it('recovers after owner death, elects one successor, and keeps live writes during discovery', { timeout: 90_000 }, async () => {
    for (let index = 0; index < 150; index++) {
      writeJsonlSession(sessionsDir, 'project-a', `session-${index}`, `history-${index}`);
    }
    const ownerConfig = { batchYieldMs: 40, maxFilesPerBatch: 25 };
    const followerConfig = { batchYieldMs: 10, maxFilesPerBatch: 25 };
    const owner = spawnWorker(ownerConfig);
    const followers = [spawnWorker(followerConfig), spawnWorker(followerConfig)];
    const all = [owner, ...followers];
    await Promise.all(all.map((worker) => worker.waitFor((event) => event.type === 'ready')));
    await Promise.all(all.map((worker) => worker.start()));

    await waitUntil(
      () => all.some((worker) => worker.events.some(
        (event) => event.type === 'progress' && event.progress?.remote !== true,
      )),
      15_000,
      'a local owner progress event',
    );
    const actualOwner = all.find((worker) => worker.events.some(
      (event) => event.type === 'progress' && event.progress?.remote !== true,
    ))!;
    const survivors = all.filter((worker) => worker !== actualOwner);

    const live = new DatabaseManager(memoryDir);
    try {
      indexSession(live, {
        id: 'live-during-discovery',
        project: 'project-a',
        cwd: '/work/project-a',
        startedAt: '2026-05-03T02:00:00Z',
        endedAt: null,
        messages: [{
          id: 'live-during-discovery-m1',
          role: 'user',
          content: 'live needle during discovery',
          timestamp: '2026-05-03T02:01:00Z',
        }],
      });
    } finally {
      live.close();
    }
    await actualOwner.kill('SIGKILL');

    const survivorDone = await Promise.all(survivors.map((worker) => worker.waitFor((event) => event.type === 'done', IMPORT_TIMEOUT_MS)));
    for (const result of survivorDone) {
      assert.equal(result.status, 'settled', JSON.stringify(result));
    }

    const manager = new DatabaseManager(memoryDir);
    try {
      assert.equal(manager.getStats().sessions, 151);
      assert.equal(manager.getStats().messages, 151);
      const matches = searchSessions(manager, 'live needle');
      assert.equal(matches.length, 1);
      const files = manager.getDb().prepare('SELECT COUNT(*) AS count FROM session_files').get() as { count: number };
      assert.equal(files.count, 150);
      const duplicateMessages = manager.getDb().prepare('SELECT COUNT(*) AS count FROM messages WHERE id = ?').get('session-0-m1') as { count: number };
      assert.equal(duplicateMessages.count, 1);
      const record = readSessionHistoryProgress(manager);
      assert.equal(record?.phase, 'complete');
      assert.equal(record?.done, 150);
    } finally {
      manager.close();
    }
  });

  it('blocks a suspended importer from publishing after a successor takes ownership', { timeout: 30_000 }, async () => {
    for (let index = 0; index < 100; index++) {
      writeJsonlSession(sessionsDir, 'project-a', `session-${index}`, `history-${index}`);
    }
    const releaseFile = path.join(tmpDir, 'release-owner');
    const config = {
      leaseStaleMs: 300,
      leaseHeartbeatMs: 60,
      pollIntervalMs: 20,
      progressIntervalMs: 10,
      batchYieldMs: 100,
      maxFilesPerBatch: 10,
      freezeAtDone: 1,
      freezeReleaseFile: releaseFile,
      freezeTimeoutMs: 15_000,
    };
    const suspended = spawnWorker(config);
    await suspended.waitFor((event) => event.type === 'ready');
    await suspended.start();
    await suspended.waitFor(
      (event) => event.type === 'progress' && event.progress?.phase === 'indexing' && event.progress.done >= 1,
      15_000,
    );
    const firstRecord = readRunRecord(memoryDir);
    assert.ok(firstRecord);
    const firstGeneration = firstRecord!.generation;
    // The frozen owner's heartbeat stops, so its lease expires before successor takeover.
    await new Promise<void>((resolve) => { setTimeout(resolve, 450); });

    const successor = spawnWorker({
      ...config,
      freezeAtDone: undefined,
      freezeReleaseFile: undefined,
      batchYieldMs: 10,
    });
    await successor.waitFor((event) => event.type === 'ready');
    await successor.start();
    const successorDone = await successor.waitFor((event) => event.type === 'done', 20_000);
    assert.equal(successorDone.status, 'settled');
    const successorRecord = readRunRecord(memoryDir);
    assert.ok(successorRecord);
    assert.equal(successorRecord!.phase, 'complete');
    assert.notEqual(successorRecord!.generation, firstGeneration);

    fs.writeFileSync(releaseFile, 'resume');
    const suspendedDone = await withTimeout(
      suspended.waitFor((event) => event.type === 'done', 14_000),
      15_000,
      null,
    );
    assert.ok(suspendedDone, 'the resumed former owner should finish without publishing');
    assert.equal(suspendedDone.finalProgress?.phase, 'idle');
    assert.equal(suspendedDone.finalProgress?.done, 0);

    const afterResumeRecord = readRunRecord(memoryDir);
    assert.deepEqual(afterResumeRecord, successorRecord, 'former owner must not overwrite newer completion or counters');
    const manager = new DatabaseManager(memoryDir);
    try {
      assert.equal(manager.getStats().sessions, 100);
      assert.equal(manager.getStats().messages, 100);
      const files = manager.getDb().prepare('SELECT COUNT(*) AS count FROM session_files').get() as { count: number };
      assert.equal(files.count, 100);
      const totalMessages = manager.getDb().prepare('SELECT COUNT(*) AS count FROM messages').get() as { count: number };
      assert.equal(totalMessages.count, 100);
    } finally {
      manager.close();
    }
  });

  it('queues a compatible manual import behind the owner and retains full-import semantics', { timeout: 30_000 }, async () => {
    for (let index = 0; index < 12; index++) {
      writeJsonlSession(sessionsDir, 'project-a', `session-${index}`, `history-${index}`);
    }
    const damaged = path.join(sessionsDir, 'project-a', 'damaged.jsonl');
    fs.writeFileSync(damaged, '{"type":"session"}\n');

    // The owner waits mid-run until the manual caller has seen its progress.
    const observedFile = path.join(tmpDir, 'observed');
    const owner = spawnWorker({
      batchYieldMs: 30,
      maxFilesPerBatch: 4,
      progressIntervalMs: 10,
      holdUntilFile: observedFile,
    });
    const manual = spawnWorker({
      mode: 'manual',
      batchYieldMs: 5,
      progressIntervalMs: 10,
    });
    await Promise.all([
      owner.waitFor((event) => event.type === 'ready'),
      manual.waitFor((event) => event.type === 'ready'),
    ]);
    await owner.start();
    await owner.waitFor((event) => event.type === 'progress' && event.progress?.remote !== true, 10_000);
    await manual.start();
    await manual.waitFor((event) => event.type === 'progress' && event.progress?.remote === true, 10_000);
    fs.writeFileSync(observedFile, '');
    const ownerDone = await owner.waitFor((event) => event.type === 'done', 20_000);
    const manualDone = await manual.waitFor((event) => event.type === 'done', 20_000);

    assert.equal(ownerDone.status, 'settled');
    assert.equal(manualDone.status, 'partial-failed');
    assert.equal(manualDone.result?.sessionsProcessed, 13, 'manual import force-reparses every candidate including the damaged one');
    assert.equal(manualDone.result?.errors.length, 1);
    assert.equal(manualDone.result?.sessionsSkipped, 12);
    assert.equal(manualDone.result?.sessionsIndexed, 0);
    assert.equal(
      manual.events.some((event) => event.type === 'progress' && event.progress?.remote === true),
      true,
      'the manual caller observes compatible owner progress instead of racing it',
    );

    const manager = new DatabaseManager(memoryDir);
    try {
      assert.equal(manager.getStats().sessions, 12);
      assert.equal(manager.getStats().messages, 12);
    } finally {
      manager.close();
    }
  });

  it('serializes a different manual root behind the startup writer', { timeout: 30_000 }, async () => {
    for (let index = 0; index < 30; index++) {
      writeJsonlSession(sessionsDir, 'project-a', `session-${index}`, `history-${index}`);
    }
    const otherRoot = path.join(tmpDir, 'other-sessions');
    writeJsonlSession(otherRoot, 'project-b', 'other-1', 'other one');
    writeJsonlSession(otherRoot, 'project-b', 'other-2', 'other two');

    const owner = spawnWorker({
      batchYieldMs: 40,
      maxFilesPerBatch: 10,
      progressIntervalMs: 10,
    });
    const manual = spawnWorker({
      sessionsDir: otherRoot,
      mode: 'manual',
      batchYieldMs: 5,
      progressIntervalMs: 10,
    });
    await Promise.all([
      owner.waitFor((event) => event.type === 'ready'),
      manual.waitFor((event) => event.type === 'ready'),
    ]);
    await owner.start();
    await owner.waitFor((event) => event.type === 'progress' && event.progress?.remote !== true, 10_000);
    await manual.start();
    const ownerDone = await owner.waitFor((event) => event.type === 'done', 20_000);
    const manualDone = await manual.waitFor((event) => event.type === 'done', 20_000);

    assert.equal(ownerDone.status, 'settled');
    assert.equal(manualDone.status, 'complete');
    assert.equal(manualDone.result?.sessionsProcessed, 2);
    assert.equal(
      manual.events.some((event) => event.type === 'progress' && event.progress?.remote === true),
      false,
      'a different root is not observed as compatible progress',
    );

    const manager = new DatabaseManager(memoryDir);
    try {
      assert.equal(manager.getStats().sessions, 32);
      assert.equal(manager.getStats().messages, 32);
    } finally {
      manager.close();
    }
  });
});
