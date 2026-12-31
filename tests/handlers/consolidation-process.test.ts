/**
 * Multi-process automatic-consolidation tests: concurrent owners, killed and
 * suspended owners, concurrent foreground writes, and manual observation.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../../src/config.js";
import { MemoryStore } from "../../src/store/memory-store.js";
import { DatabaseManager } from "../../src/store/db.js";
import { AtomicLockCoordinator } from "../../src/store/atomic-lock-coordinator.js";
import { registerConsolidateCommand } from "../../src/handlers/auto-consolidate.js";
import { readOverflowEpisodes } from "../../src/store/overflow-episodes.js";
import {
  consolidationIdentityHash,
  listConsolidationCheckpoints,
} from "../../src/store/consolidation-state.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TSX_CLI = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const WORKER_FIXTURE = path.join(REPO_ROOT, "tests", "helpers", "consolidation-worker.ts");

interface WorkerRecord {
  child: ChildProcessWithoutNullStreams;
  pid: number | undefined;
  events: Array<Record<string, unknown>>;
  stderr(): string;
  waitFor(
    predicate: (event: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  waitForExit(timeoutMs?: number): Promise<number | null>;
  bringUpToDate(): Promise<void>;
}

async function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await promise;
}

// Windows runners start several tsx workers slowly; these bound hangs, not speed.
async function waitForFile(filePath: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      await sleep(10);
    }
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

function spawnWorker(
  memoryDir: string,
  configPath: string,
  lockDir: string,
  extraEnv: Record<string, string> = {},
): WorkerRecord {
  const child = spawn(process.execPath, [TSX_CLI, WORKER_FIXTURE, memoryDir, configPath], {
    cwd: REPO_ROOT,
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      PI_HERMES_CONSOLIDATION_LOCK_DIR: lockDir,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buffer = "";
  let stderrText = "";
  const events: Array<Record<string, unknown>> = [];
  const exit = Promise.withResolvers<number | null>();
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        events.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Ignore non-JSON output (should not happen in the fixture).
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf8");
  });
  child.once("exit", (code) => exit.resolve(code));
  child.once("error", (error) => exit.reject(error));

  return {
    child,
    pid: child.pid,
    events,
    stderr: () => stderrText,
    async waitFor(predicate, timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = events.find(predicate);
        if (found) return found;
        if (child.exitCode !== null) {
          const foundAfter = events.find(predicate);
          if (foundAfter) return foundAfter;
          throw new Error(`worker exited before expected event; stderr: ${stderrText}`);
        }
        await sleep(10);
      }
      throw new Error(`timed out waiting for worker event; stderr: ${stderrText}`);
    },
    async waitForExit(timeoutMs = 45_000) {
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(() => {
        timeout.reject(new Error(`worker did not exit in ${timeoutMs}ms; stderr: ${stderrText}`));
      }, timeoutMs);
      try {
        return await Promise.race([exit.promise, timeout.promise]);
      } finally {
        // A pending timer keeps the test process alive after its last test.
        clearTimeout(timer);
      }
    },
    async bringUpToDate() {
      await sleep(20);
    },
  };
}

function signalWorker(worker: WorkerRecord, signal: NodeJS.Signals): void {
  if (worker.child.exitCode !== null || worker.pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(worker.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    // The fixture is spawned detached so the tsx wrapper and its worker share
    // one process group; signal both together.
    process.kill(-worker.pid, signal);
  } catch {
    try { worker.child.kill(signal); } catch { /* already gone */ }
  }
}

interface ProcessFixture {
  root: string;
  memoryDir: string;
  lockDir: string;
  configPath: string;
  config: ReturnType<typeof loadConfig>;
  store: MemoryStore;
  entries: string[];
  markerPath: string;
  releasePath: string;
  spawn(extraEnv?: Record<string, string>): WorkerRecord;
}

async function createProcessFixture(
  t: { after: (fn: () => void | Promise<void>) => void },
  options: { charLimit?: number; timeoutMs?: number; entries?: string[] } = {},
): Promise<ProcessFixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-consolidation-process-"));
  const memoryDir = path.join(root, "memory");
  const lockDir = path.join(root, "locks");
  const configPath = path.join(root, "config.json");
  const markerPath = path.join(root, "request-started");
  const releasePath = path.join(root, "request-release");
  const previousLockDir = process.env.PI_HERMES_CONSOLIDATION_LOCK_DIR;
  process.env.PI_HERMES_CONSOLIDATION_LOCK_DIR = lockDir;

  const config = {
    ...loadConfig(path.join(root, "missing-config.json")),
    memoryDir,
    memoryMode: "policy-only" as const,
    memoryOverflowStrategy: "auto-consolidate" as const,
    memoryCharLimit: options.charLimit ?? 150,
    autoConsolidate: true,
    overflowGraceMs: 0,
    consolidationTimeoutMs: options.timeoutMs ?? 15_000,
    consolidationChunkChars: 4_000,
    autoConsolidationWarnOnFailure: true,
  };
  await fs.writeFile(configPath, JSON.stringify(config, null, 2), "utf-8");
  const store = new MemoryStore(config);
  store.setConsolidator(async () => ({ consolidated: false }));
  await store.loadFromDisk();
  const entries = options.entries ?? [
    "process fact one ".repeat(12).trim(),
    "process fact two ".repeat(12).trim(),
  ];
  for (const entry of entries) {
    const result = await store.add("memory", entry);
    assert.equal(result.success, true, result.error);
  }
  const workers = new Set<WorkerRecord>();
  t.after(async () => {
    for (const worker of workers) {
      if (worker.child.exitCode === null) signalWorker(worker, "SIGKILL");
    }
    AtomicLockCoordinator.closeHandles();
    if (previousLockDir === undefined) delete process.env.PI_HERMES_CONSOLIDATION_LOCK_DIR;
    else process.env.PI_HERMES_CONSOLIDATION_LOCK_DIR = previousLockDir;
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  });

  return {
    root,
    memoryDir,
    lockDir,
    configPath,
    config,
    store,
    entries,
    markerPath,
    releasePath,
    spawn(extraEnv = {}) {
      const worker = spawnWorker(memoryDir, configPath, lockDir, extraEnv);
      workers.add(worker);
      return worker;
    },
  };
}

async function episodeState(fixture: ProcessFixture) {
  const identity = await fixture.store.getStorageIdentity("memory");
  return { identity, row: (await readOverflowEpisodes(fixture.memoryDir))[identity] };
}

async function readMemoryEntries(memoryDir: string): Promise<string[]> {
  const raw = await fs.readFile(path.join(memoryDir, "MEMORY.md"), "utf-8").catch(() => "");
  return raw.trim()
    ? raw.split("\n§\n").map((entry) => entry.replace(/\s*<!--.*?-->\s*$/s, "").trim()).filter(Boolean)
    : [];
}

describe("automatic consolidation across processes", { concurrency: 1 }, () => {
  it("lets five concurrent processes share one proposal owner with silent observers", async (t) => {
    const fixture = await createProcessFixture(t);
    AtomicLockCoordinator.closeHandles();
    const workers = Array.from({ length: 5 }, () => fixture.spawn({
      SWEEP_HOLD: "1",
      SWEEP_MARKER: fixture.markerPath,
      SWEEP_RELEASE: fixture.releasePath,
    }));
    await Promise.all(workers.map((worker) => worker.waitFor((event) => event.event === "started")));
    await waitForFile(fixture.markerPath);
    await sleep(250);
    await fs.writeFile(fixture.releasePath, "go", "utf-8");
    await Promise.all(workers.map((worker) => worker.waitForExit()));

    const requestEvents = workers.flatMap((worker) =>
      worker.events.filter((event) => event.event === "request"),
    );
    assert.equal(requestEvents.length, 1, "only the owner requests a proposal");
    const results = workers
      .map((worker) => worker.events.find((event) => event.event === "result"))
      .filter((result): result is Record<string, unknown> => result !== undefined);
    assert.equal(results.length, 5);
    assert.equal(results.filter((result) => result.consolidated === 1).length, 1);
    assert.equal(results.filter((result) => result.failed === 1).length, 0);
    for (const result of results) {
      assert.deepEqual(result.notes, [], "no contention notes");
      assert.deepEqual(result.warnings, [], "no contention warnings");
    }
    const episode = await episodeState(fixture);
    assert.equal(episode.row?.openAt, null, "the episode closes once the owner finishes");
    assert.ok((episode.row?.cooldownUntil ?? 0) > Date.now());
  });

  it("takes over after a killed owner without losing eligible entries", async (t) => {
    const fixture = await createProcessFixture(t);
    AtomicLockCoordinator.closeHandles();
    const killed = fixture.spawn({
      SWEEP_HOLD: "1",
      SWEEP_HANG: "1",
      SWEEP_MARKER: fixture.markerPath,
    });
    await killed.waitFor((event) => event.event === "request");
    await killed.waitFor((event) => event.event === "progress");
    signalWorker(killed, "SIGKILL");
    await killed.waitForExit();

    const successor = fixture.spawn();
    await successor.waitForExit();
    const request = successor.events.find((event) => event.event === "request");
    assert.equal(request?.entries, 2, "successor received the original eligible entries");
    const result = successor.events.find((event) => event.event === "result");
    assert.equal(result?.consolidated, 1);
    assert.deepEqual(result?.warnings, []);
    assert.deepEqual(await readMemoryEntries(fixture.memoryDir), []);
    const episode = await episodeState(fixture);
    assert.equal(episode.row?.openAt, null);
    assert.ok((episode.row?.cooldownUntil ?? 0) > 0);
  });

  it("discards a suspended former owner's late proposal after takeover", async (t) => {
    if (process.platform === "win32") {
      t.skip("SIGSTOP/SIGCONT are not available on Windows");
      return;
    }
    const fixture = await createProcessFixture(t, { timeoutMs: 15_000 });
    const staleMs = "700";
    AtomicLockCoordinator.closeHandles();
    const former = fixture.spawn({
      SWEEP_HOLD: "1",
      SWEEP_MODE: "stale-edit",
      SWEEP_MARKER: fixture.markerPath,
      SWEEP_RELEASE: fixture.releasePath,
      PI_HERMES_CONSOLIDATION_LOCK_STALE_MS: staleMs,
    });
    await former.waitFor((event) => event.event === "request");
    signalWorker(former, "SIGSTOP");
    // Cross-process lease expiry needs a real suspended-owner window.
    await sleep(1_000);

    const successor = fixture.spawn({
      PI_HERMES_CONSOLIDATION_LOCK_STALE_MS: staleMs,
    });
    await successor.waitForExit();
    const successorResult = successor.events.find((event) => event.event === "result");
    assert.equal(successorResult?.consolidated, 1);
    assert.deepEqual(successorResult?.warnings, []);
    assert.deepEqual(await readMemoryEntries(fixture.memoryDir), []);
    const afterSuccessor = await episodeState(fixture);
    assert.equal(afterSuccessor.row?.openAt, null);
    assert.ok((afterSuccessor.row?.cooldownUntil ?? 0) > 0);
    const cooldown = afterSuccessor.row?.cooldownUntil;

    await fs.writeFile(fixture.releasePath, "resume", "utf-8");
    signalWorker(former, "SIGCONT");
    await former.waitForExit();
    const formerResult = former.events.find((event) => event.event === "result");
    assert.equal(formerResult?.deferred, 1, "former owner discards its late response");
    assert.equal(formerResult?.consolidated, 0);
    assert.equal(formerResult?.failed, 0);
    assert.deepEqual(formerResult?.warnings, []);
    assert.deepEqual(formerResult?.notes, []);
    assert.equal((await readMemoryEntries(fixture.memoryDir)).length, 0, "stale edit did not land");
    const afterFormer = await episodeState(fixture);
    assert.equal(afterFormer.row?.openAt, null);
    assert.equal(afterFormer.row?.cooldownUntil, cooldown, "former owner did not alter cooldown");
    const metadataDb = new DatabaseManager(fixture.memoryDir);
    metadataDb.setQuickCheckOnOpen(false);
    try {
      const checkpoints = listConsolidationCheckpoints(
        metadataDb,
        consolidationIdentityHash(afterFormer.identity),
        "memory",
      );
      assert.deepEqual(checkpoints, [], "former owner did not recreate metadata");
    } finally {
      metadataDb.close();
    }
    const lastProgress = former.events
      .filter((event) => event.event === "progress")
      .at(-1);
    assert.equal(lastProgress?.phase, "idle", "former owner cleared its running progress");
  });

  it("allows a foreground write during model wait and discards the stale proposal", async (t) => {
    const fixture = await createProcessFixture(t);
    AtomicLockCoordinator.closeHandles();
    const worker = fixture.spawn({
      SWEEP_HOLD: "1",
      SWEEP_MODE: "remove-first",
      SWEEP_MARKER: fixture.markerPath,
      SWEEP_RELEASE: fixture.releasePath,
    });
    await worker.waitFor((event) => event.event === "request");

    const writer = new MemoryStore(fixture.config);
    await writer.loadFromDisk();
    const write = await writer.add("memory", "foreground concurrent fact");
    assert.equal(write.success, true, write.error);
    assert.equal(worker.child.exitCode, null, "worker still waiting on the model");
    await fs.writeFile(fixture.releasePath, "go", "utf-8");
    await worker.waitForExit();

    const result = worker.events.find((event) => event.event === "result");
    assert.equal(result?.deferred, 1);
    assert.deepEqual(result?.warnings, []);
    assert.match((result?.notes as string[]).join(" "), /stale proposal/);
    const entries = await readMemoryEntries(fixture.memoryDir);
    assert.equal(entries.length, 3, "foreground entry survived and stale removal did not land");
    assert.ok(entries.includes("foreground concurrent fact"));
    const episode = await episodeState(fixture);
    assert.notEqual(episode.row?.openAt, null);
    assert.equal(episode.row?.cooldownUntil, 0);
  });

  it("shows automatic progress on /memory-consolidate without starting a second proposal", async (t) => {
    const fixture = await createProcessFixture(t);
    AtomicLockCoordinator.closeHandles();
    const worker = fixture.spawn({
      SWEEP_HOLD: "1",
      SWEEP_MARKER: fixture.markerPath,
      SWEEP_RELEASE: fixture.releasePath,
    });
    await worker.waitFor((event) => event.event === "request");

    const dbManager = new DatabaseManager(fixture.memoryDir);
    dbManager.setQuickCheckOnOpen(false);
    let execCalls = 0;
    let handler: ((args: unknown, ctx: unknown) => Promise<void>) | undefined;
    const manualPi = {
      on: () => {},
      registerTool: () => {},
      registerCommand: (_name: string, command: { handler: typeof handler }) => {
        handler = command.handler;
      },
      exec: async () => {
        execCalls++;
        throw new Error("manual observation must not spawn a child");
      },
    } as unknown as ExtensionAPI;
    const notifications: string[] = [];
    try {
      registerConsolidateCommand(manualPi, fixture.store, 15_000, null, null, fixture.config, dbManager);
      assert.ok(handler);
      await handler!({}, {
        signal: undefined,
        ui: { notify: (message: string) => { notifications.push(message); } },
      });
      assert.ok(
        notifications.some((message) => message.includes("automatic consolidation in progress")),
        `expected automatic progress notice, got: ${notifications.join(" | ")}`,
      );
      assert.equal(execCalls, 0);
      assert.equal(
        worker.events.filter((event) => event.event === "request").length,
        1,
        "no second model request was started",
      );
    } finally {
      dbManager.close();
    }
    await fs.writeFile(fixture.releasePath, "go", "utf-8");
    await worker.waitForExit();
    const result = worker.events.find((event) => event.event === "result");
    assert.equal(result?.consolidated, 1);
    assert.equal(result?.requests, 1);
  });
});
