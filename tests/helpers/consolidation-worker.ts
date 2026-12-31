/**
 * Cross-process automatic-consolidation worker for consolidation-process tests.
 *
 * Prints JSON lines on stdout:
 *   {"event":"started","pid":...}
 *   {"event":"request","pid":...,"entries":n}
 *   {"event":"result","pid":...,"consolidated":n,"deferred":n,"failed":n,"notes":[],"warnings":[]}
 *
 * Env:
 *   PI_HERMES_CONSOLIDATION_LOCK_DIR  shared lock root
 *   SWEEP_MODE=remove-all|remove-first|stale-edit
 *   SWEEP_HOLD=1 + SWEEP_MARKER + SWEEP_RELEASE  hold the proposal until a release file exists
 *   SWEEP_HANG=1                                  never return from the proposal
 *   SWEEP_PROJECT_TARGET=1                        sweep only project memory target
 */

import * as fs from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../../src/config.js";
import { MemoryStore } from "../../src/store/memory-store.js";
import { DatabaseManager } from "../../src/store/db.js";
import { AtomicLockCoordinator } from "../../src/store/atomic-lock-coordinator.js";
import { runAutomaticSweep } from "../../src/handlers/consolidation-sweep.js";

function emit(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

async function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await promise;
}

async function waitForFile(filePath: string): Promise<void> {
  while (true) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      await sleep(15);
    }
  }
}

const memoryDir = process.argv[2];
const configPath = process.argv[3];
if (!memoryDir || !configPath) {
  console.error("usage: consolidation-worker <memoryDir> <configPath>");
  process.exit(2);
}

const config = { ...loadConfig(configPath), memoryDir };
const store = new MemoryStore(config);
store.setConsolidator(async () => ({ consolidated: false }));
await store.loadFromDisk();
const dbManager = new DatabaseManager(memoryDir);
dbManager.setQuickCheckOnOpen(false);
const mode = process.env.SWEEP_MODE ?? "remove-all";
const projectTarget = process.env.SWEEP_PROJECT_TARGET === "1";
let requests = 0;

emit({ event: "started", pid: process.pid });

const pi = {
  on: () => {},
  registerTool: () => {},
  registerCommand: () => {},
  exec: async () => {
    throw new Error("worker proposal transport must stay tool-free");
  },
} as unknown as ExtensionAPI;

try {
  const result = await runAutomaticSweep(
    pi,
    store,
    config,
    dbManager,
    undefined,
    (target, progress) => {
      emit({ event: "progress", pid: process.pid, target, phase: progress.phase, remote: progress.remote ?? false });
    },
    {
      projectTarget,
      requestProposal: async (req) => {
        requests++;
        emit({ event: "request", pid: process.pid, entries: req.entries.length });
        if (process.env.SWEEP_HOLD === "1") {
          const marker = process.env.SWEEP_MARKER;
          const release = process.env.SWEEP_RELEASE;
          if (marker) await fs.writeFile(marker, String(process.pid), "utf-8");
          if (process.env.SWEEP_HANG === "1") {
            await Promise.withResolvers<void>().promise;
          }
          if (release) await waitForFile(release);
        }
        if (mode === "stale-edit") {
          return {
            ok: true as const,
            edits: [{
              action: "replace" as const,
              oldText: req.entries[0]!,
              content: "STALE OLD EDIT",
            }],
            transport: "direct" as const,
            elapsedMs: 5,
          };
        }
        if (mode === "remove-first") {
          return {
            ok: true as const,
            edits: req.entries.slice(0, 1).map((entry) => ({ action: "remove" as const, oldText: entry })),
            transport: "direct" as const,
            elapsedMs: 5,
          };
        }
        return {
          ok: true as const,
          edits: req.entries.map((entry) => ({ action: "remove" as const, oldText: entry })),
          transport: "direct" as const,
          elapsedMs: 5,
        };
      },
    },
  );
  emit({ event: "result", pid: process.pid, requests, ...result });
} catch (error) {
  emit({
    event: "error",
    pid: process.pid,
    message: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
} finally {
  try { dbManager.close(); } catch { /* ignored */ }
  AtomicLockCoordinator.closeHandles();
}
