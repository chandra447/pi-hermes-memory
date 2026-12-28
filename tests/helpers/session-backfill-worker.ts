import fs from 'node:fs';
import path from 'node:path';
import { DatabaseManager } from '../../src/store/db.ts';
import { scheduleSessionBackfill, type SessionBackfillState } from '../../src/handlers/session-backfill.ts';
import { runSessionHistory } from '../../src/store/session-history-owner.ts';

interface WorkerConfig {
  sessionsDir: string;
  memoryDir: string;
  mode?: 'incremental' | 'manual';
  retentionCutoffMs?: number;
  retentionDays?: number;
  excludeDirs?: string[];
  activeProjectDir?: string;
  maxFilesPerBatch?: number;
  leaseStaleMs?: number;
  leaseHeartbeatMs?: number;
  pollIntervalMs?: number;
  progressIntervalMs?: number;
  batchYieldMs?: number;
  /** Pause between batches until this file exists. The lease heartbeat keeps running. */
  holdUntilFile?: string;
  freezeAtDone?: number;
  freezeReleaseFile?: string;
  freezeTimeoutMs?: number;
}

import { AtomicLockCoordinator } from '../../src/store/atomic-lock-coordinator.ts';
if ((globalThis as { __OLD_RENEW?: boolean }).__OLD_RENEW) AtomicLockCoordinator.prototype.isCurrentOwner = () => false;
const config = JSON.parse(process.argv[2] ?? '{}') as WorkerConfig;
const dbManager = new DatabaseManager(config.memoryDir, {
  recoveryLockWaitMs: 2_000,
});

let started = false;
let exited = false;

function emit(value: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(value) + '\n');
}

async function finish(value: Record<string, unknown>, code = 0): Promise<void> {
  if (exited) return;
  exited = true;
  try { dbManager.close(); } catch { /* ignore */ }
  await new Promise<void>((resolve) => {
    process.stdout.write(JSON.stringify(value) + '\n', () => resolve());
  });
  process.exit(code);
}

const { batchYieldMs = 0, holdUntilFile } = config;
const batchYield = batchYieldMs > 0 || holdUntilFile
  ? async () => {
      do {
        await new Promise<void>((resolve) => { setTimeout(resolve, batchYieldMs || 10); });
      } while (holdUntilFile && !fs.existsSync(holdUntilFile));
    }
  : undefined;

let lastProgress: unknown = null;
let frozen = false;
const notifications: Array<{ message: string; level: string }> = [];

function maybeFreeze(progress: { phase: string; done: number }): void {
  if (!config.freezeAtDone || frozen) return;
  if (progress.phase !== 'indexing' || progress.done < config.freezeAtDone) return;
  frozen = true;
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + (config.freezeTimeoutMs ?? 15_000);
  while (Date.now() < deadline) {
    if (config.freezeReleaseFile && fs.existsSync(config.freezeReleaseFile)) break;
    Atomics.wait(waiter, 0, 0, 25);
  }
}

async function start(): Promise<void> {
  if (started) return;
  started = true;
  try {
    if (config.mode === 'manual') {
      const outcome = await runSessionHistory(dbManager, {
        sessionsDir: config.sessionsDir,
        mode: 'manual',
        retentionCutoffMs: config.retentionCutoffMs,
        retentionDays: config.retentionDays,
        excludeDirs: config.excludeDirs,
        leaseStaleMs: config.leaseStaleMs,
        leaseHeartbeatMs: config.leaseHeartbeatMs,
        pollIntervalMs: config.pollIntervalMs,
        progressIntervalMs: config.progressIntervalMs ?? 20,
        batchYield,
        onProgress: (progress) => {
          lastProgress = progress;
          emit({ type: 'progress', pid: process.pid, progress });
        },
      });
      await finish({
        type: 'done',
        pid: process.pid,
        mode: 'manual',
        status: outcome.status,
        error: outcome.error instanceof Error ? outcome.error.message : outcome.error,
        errorKind: outcome.errorKind,
        result: outcome.result,
        stats: dbManager.getStats(),
        finalProgress: lastProgress,
      });
      return;
    }

    const state: SessionBackfillState = { inProgress: false, promise: null };
    const scheduled = scheduleSessionBackfill(dbManager, config.sessionsDir, {
      state,
      retentionCutoffMs: config.retentionCutoffMs,
      retentionDays: config.retentionDays,
      sessionIndexExclude: config.excludeDirs,
      activeProjectDir: config.activeProjectDir,
      maxFilesToIndex: config.maxFilesPerBatch,
      leaseStaleMs: config.leaseStaleMs,
      leaseHeartbeatMs: config.leaseHeartbeatMs,
      pollIntervalMs: config.pollIntervalMs,
      progressIntervalMs: config.progressIntervalMs ?? 20,
      batchYield,
      onProgress: (progress) => {
        lastProgress = progress;
        emit({ type: 'progress', pid: process.pid, progress });
        maybeFreeze(progress);
      },
      notify: (message, level) => {
        notifications.push({ message, level });
        emit({ type: 'notify', pid: process.pid, message, level });
      },
    });
    if (!scheduled || !state.promise) {
      await finish({ type: 'done', pid: process.pid, status: 'not-scheduled', stats: dbManager.getStats(), notifications });
      return;
    }
    await state.promise;
    await finish({
      type: 'done',
      pid: process.pid,
      mode: 'incremental',
      status: 'settled',
      notifications,
      stats: dbManager.getStats(),
      finalProgress: lastProgress,
    });
  } catch (error) {
    await finish({
      type: 'error',
      pid: process.pid,
      message: error instanceof Error ? error.message : String(error),
    }, 1);
  }
}

process.stdin.resume();
process.stdin.once('data', () => {
  process.stdin.pause();
  void start();
});
emit({ type: 'ready', pid: process.pid, cwd: path.basename(config.sessionsDir ?? '') });
