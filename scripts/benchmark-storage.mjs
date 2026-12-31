#!/usr/bin/env node
// Run from a development checkout: node --import tsx scripts/benchmark-storage.mjs [--profile full] [--plan] [--budget-file path]
// Measures storage operations on disposable synthetic data. Never prints stored content.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { monitorEventLoopDelay } from "node:perf_hooks";

const SELF = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SELF), "..");
const SENTINEL = "__BENCH_STORAGE_SENTINEL__";
const MARKER = "__BENCH_JSON__";
const END = "__END__";
const SEED = 1;
const HEARTBEAT_MS = 10;
const ACTIVE_CHILDREN = new Set();
let TEMP_ROOT = null;
let CLOSE_LOCKS = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value, digits = 4) => Number(value.toFixed(digits));
const iso = (offset) => new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString();

function rawError(error) {
  if (!error || typeof error !== "object") return "Error";
  const name = typeof error.name === "string" ? error.name : "Error";
  const code = typeof error.code === "string" ? error.code : "";
  return code ? `${name} (${code})` : name;
}

function isBusy(error) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`;
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|table is locked/i.test(text);
}

function planFor(profile) {
  if (profile === "quick") {
    return {
      memories: 250, memoryWrites: 250, memoryReads: 500, memorySearches: 100,
      sessions: 8, messagesPerSession: 40, sessionSearches: 50,
      writers: 4, writerWrites: 50,
      contentionCycles: 1, contentionHoldMs: 120,
      liveMessages: 4, liveHoldMs: 120,
      recoveryMemories: 50, recoverySessions: 2, recoveryMessagesPerSession: 30,
      shutdownMemories: 100, shutdownMessages: 10,
    };
  }
  if (profile === "full") {
    return {
      memories: 5000, memoryWrites: 5000, memoryReads: 10000, memorySearches: 500,
      sessions: 80, messagesPerSession: 120, sessionSearches: 300,
      writers: 8, writerWrites: 250,
      contentionCycles: 5, contentionHoldMs: 400,
      liveMessages: 40, liveHoldMs: 250,
      recoveryMemories: 1000, recoverySessions: 20, recoveryMessagesPerSession: 100,
      shutdownMemories: 1000, shutdownMessages: 100,
    };
  }
  return null;
}

function fixtureFrom(plan) {
  return {
    memories: plan.memories,
    memoryWrites: plan.memoryWrites,
    memoryReads: plan.memoryReads,
    memorySearches: plan.memorySearches,
    sessions: plan.sessions,
    messages: plan.sessions * plan.messagesPerSession,
    sessionSearches: plan.sessionSearches,
    writers: plan.writers,
    writerWrites: plan.writers * plan.writerWrites,
    liveMessages: plan.liveMessages,
    recoveryMemories: plan.recoveryMemories,
    recoveryMessages: plan.recoverySessions * plan.recoveryMessagesPerSession,
  };
}

function baseOutput(profile, planFlag, fixture) {
  return {
    ok: false,
    schemaVersion: 1,
    profile,
    plan: planFlag,
    seed: SEED,
    runtime: { node: process.versions.node, platform: process.platform, arch: process.arch },
    fixture,
    metrics: {},
    checks: [],
    failures: [],
  };
}

function emit(output) {
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = output.ok ? 0 : 2;
}

function parseArgs(argv) {
  let profile = "quick";
  let plan = false;
  let budgetPath = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--plan") {
      plan = true;
    } else if (arg === "--profile") {
      const value = argv[++i];
      if (!planFor(value ?? "")) throw new Error("unknown profile");
      profile = value;
    } else if (arg === "--budget-file") {
      const value = argv[++i];
      if (!value) throw new Error("missing budget file");
      budgetPath = value;
    } else {
      throw new Error("unknown option");
    }
  }
  return { profile, plan, budgetPath };
}

function loadBudget(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    throw new Error("budget file is not readable JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("budget file must be a JSON object");
  }
  for (const value of Object.values(parsed)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error("budget values must be non-negative finite numbers");
    }
  }
  return parsed;
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const totalMs = samples.reduce((sum, value) => sum + value, 0);
  const percentile = (p) => sorted.length === 0
    ? 0
    : sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
  return {
    ops: samples.length,
    totalMs: round(totalMs),
    opsPerSec: totalMs > 0 ? round(samples.length / (totalMs / 1000), 2) : 0,
    p50Ms: round(percentile(0.5)),
    p95Ms: round(percentile(0.95)),
    p99Ms: round(percentile(0.99)),
  };
}

function parseMarker(stdout) {
  const match = new RegExp(`${MARKER}(.*?)${END}`, "s").exec(stdout);
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch { return null; }
}

function spawnChild(args, timeoutMs, onStdout) {
  const child = spawn(process.execPath, ["--import", "tsx", SELF, "--child", ...args], {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: args[0] === "writer" ? ["ignore", "pipe", "inherit", "ipc"] : ["ignore", "pipe", "inherit"],
  });
  ACTIVE_CHILDREN.add(child);
  let stdout = "";
  let timer;
  const exited = new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      clearTimeout(timer);
      ACTIVE_CHILDREN.delete(child);
      fn(value);
    };
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish(reject, new Error("child timeout"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      onStdout?.(stdout);
    });
    child.once("error", (error) => finish(reject, new Error(rawError(error))));
    child.once("close", (code, signal) => {
      if (code === 0) finish(resolve);
      else {
        const parsed = parseMarker(stdout);
        finish(reject, new Error(parsed?.error ?? `child exit ${code ?? signal}`));
      }
    });
  });
  return { child, stdout: () => stdout, exited };
}

// Include all writers in the same interval. Opening a manager runs schema checks;
// closing one runs a WAL checkpoint. Neither belongs in another writer's workload.
async function runWriters(dir, plan) {
  const workers = Array.from({ length: plan.writers }, (_, index) =>
    spawnChild(["writer", dir, String(plan.writerWrites), String(index)], 60_000));
  async function barrier(phase) {
    await Promise.all(workers.map(async ({ child, exited }) => {
      const message = await Promise.race([once(child, "message"), exited]);
      if (message?.[0] !== phase) throw new Error(`writer exited before ${phase}`);
    }));
    for (const { child } of workers) child.send(phase);
  }
  try {
    await barrier("ready");
    await barrier("done");
    await Promise.all(workers.map(worker => worker.exited));
    return workers.map(worker => {
      const result = parseMarker(worker.stdout());
      if (!result?.ok) throw new Error(result?.error ?? "child output invalid");
      return result;
    });
  } finally {
    for (const { child } of workers) if (child.connected) child.kill();
    await Promise.allSettled(workers.map(worker => worker.exited));
  }
}

async function reachBarrier(phase) {
  const reply = once(process, "message");
  process.send(phase);
  await reply;
}

async function withLockChild(dbPath, holdMs, action) {
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });
  const proc = spawnChild(["lock", dbPath, String(holdMs)], holdMs + 10_000, (out) => {
    if (out.includes("READY")) markReady();
  });
  try {
    await Promise.race([ready, proc.exited]);
    if (!proc.stdout().includes("READY")) throw new Error("lock child did not become ready");
    return await action();
  } catch (error) {
    try { proc.child.kill("SIGKILL"); } catch { /* already gone */ }
    throw error;
  } finally {
    await proc.exited.catch(() => {});
  }
}

function createHeartbeat(intervalMs) {
  let last = performance.now();
  let maxGapMs = 0;
  let ticks = 0;
  let timer = null;
  let stopped = false;
  let resolveDone = null;
  const tick = () => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
    ticks++;
    if (stopped) {
      timer = null;
      resolveDone?.();
      return;
    }
    timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, intervalMs);
  return {
    finish() {
      stopped = true;
      return new Promise((resolve) => {
        resolveDone = () => resolve({ maxGapMs: round(maxGapMs), ticks });
      });
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

async function runChild(args) {
  const mode = args[0];
  if (mode === "lock") {
    const dbPath = args[1];
    const holdMs = Number(args[2]);
    let db;
    try {
      const { openSqliteDatabase } = await import("../src/store/sqlite/index.ts");
      db = openSqliteDatabase(dbPath);
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("READY\n");
      await sleep(holdMs);
      db.exec("COMMIT");
      db.close();
    } catch (error) {
      try { db?.exec("ROLLBACK"); } catch { /* ignore */ }
      try { db?.close(); } catch { /* ignore */ }
      process.stdout.write(`\n${MARKER}${JSON.stringify({ ok: false, error: rawError(error) })}${END}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (mode === "writer") {
    const memoryDir = args[1];
    const count = Number(args[2]);
    const index = Number(args[3]);
    let manager;
    let writes = 0;
    let busyErrors = 0;
    try {
      const [{ DatabaseManager }, { addMemory }] = await Promise.all([
        import("../src/store/db.ts"),
        import("../src/store/sqlite-memory-store.ts"),
      ]);
      manager = new DatabaseManager(memoryDir);
      manager.setQuickCheckOnOpen(false);
      manager.getDb();
      await reachBarrier("ready");
      const started = performance.now();
      for (let i = 0; i < count; i++) {
        try {
          addMemory(manager, `writer ${index} memory ${i} ${SENTINEL}`, "memory", null);
          writes++;
        } catch (error) {
          if (isBusy(error)) busyErrors++;
          else throw error;
        }
      }
      const ms = performance.now() - started;
      await reachBarrier("done");
      process.stdout.write(`\n${MARKER}${JSON.stringify({ ok: true, writes, busyErrors, ms })}${END}\n`);
    } catch (error) {
      process.stdout.write(`\n${MARKER}${JSON.stringify({ ok: false, error: rawError(error), writes, busyErrors })}${END}\n`);
      process.exitCode = 1;
    } finally {
      try { manager?.close(); } catch { /* ignore */ }
    }
    return;
  }
  process.exitCode = 2;
}

async function loadModules() {
  const [db, memory, indexer, search, live, locks, sqlite] = await Promise.all([
    import("../src/store/db.ts"),
    import("../src/store/sqlite-memory-store.ts"),
    import("../src/store/session-indexer.ts"),
    import("../src/store/session-search.ts"),
    import("../src/handlers/session-live-index.ts"),
    import("../src/store/atomic-lock-coordinator.ts"),
    import("../src/store/sqlite/index.ts"),
  ]);
  return {
    DatabaseManager: db.DatabaseManager,
    addMemory: memory.addMemory,
    getMemories: memory.getMemories,
    searchMemories: memory.searchMemories,
    indexSessionFromFile: indexer.indexSessionFromFile,
    indexSession: indexer.indexSession,
    getIndexedMessageCount: search.getIndexedMessageCount,
    searchSessions: search.searchSessions,
    scheduleLiveSessionIndex: live.scheduleLiveSessionIndex,
    waitForLiveSessionIndex: live.waitForLiveSessionIndex,
    sessionLiveIndexDelayMs: live.SESSION_LIVE_INDEX_DELAY_MS,
    AtomicLockCoordinator: locks.AtomicLockCoordinator,
    openSqliteDatabase: sqlite.openSqliteDatabase,
  };
}

function corruptRecoverableIndexPage(openDb, dbPath, indexName) {
  const db = openDb(dbPath);
  let pageSize;
  let pageNumber;
  try {
    pageSize = db.pragma("page_size", { simple: true });
    const row = db.prepare(`
      SELECT pageno FROM dbstat
      WHERE name = ? AND pagetype IN ('internal', 'leaf')
      ORDER BY pageno ASC LIMIT 1
    `).get(indexName);
    pageNumber = row?.pageno;
  } finally {
    db.close();
  }
  if (!Number.isFinite(pageSize) || !Number.isFinite(pageNumber) || pageNumber <= 1) {
    throw new Error("corrupt fixture unavailable");
  }
  const buffer = fs.readFileSync(dbPath);
  const offset = (pageNumber - 1) * pageSize;
  for (let i = 0; i < 16 && offset + i < buffer.length; i++) buffer[offset + i] ^= 0xff;
  fs.writeFileSync(dbPath, buffer);
}

function sessionSnapshot(sessionId, messages) {
  return {
    getHeader: () => ({ id: sessionId, timestamp: iso(0), cwd: "/work/bench-project" }),
    getEntries: () => messages,
  };
}

function parsedSession(sessionId, contents) {
  return {
    id: sessionId,
    project: "bench-project",
    cwd: "/work/bench-project",
    startedAt: iso(0),
    endedAt: null,
    messages: contents.map((content, index) => ({
      id: `${sessionId}-msg-${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      content,
      timestamp: iso(index + 1),
    })),
  };
}

async function main(argv) {
  const output = baseOutput(null, false, {});
  const record = (name, ok) => {
    output.checks.push({ name, ok: Boolean(ok) });
    if (!ok) output.failures.push({ kind: "check", metric: name, message: `check failed: ${name}` });
  };
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    output.failures.push({ kind: "usage", message: error instanceof Error ? error.message : "usage error" });
    emit(output);
    return;
  }
  const plan = planFor(options.profile);
  const fixture = fixtureFrom(plan);
  Object.assign(output, { profile: options.profile, plan: options.plan, fixture });
  let budget = null;
  if (options.budgetPath) {
    try {
      budget = loadBudget(options.budgetPath);
    } catch (error) {
      output.failures.push({ kind: "usage", message: error instanceof Error ? error.message : "invalid budget file" });
      emit(output);
      return;
    }
  }
  if (options.plan) {
    output.ok = true;
    emit(output);
    return;
  }

  const managers = new Set();
  let modules = null;
  let baselineRss = 0;
  let peakRss = 0;
  const sampleRss = () => {
    const value = process.memoryUsage().rss;
    if (value > peakRss) peakRss = value;
    return value;
  };
  const openManager = (directory, quickCheck = false) => {
    const manager = new modules.DatabaseManager(directory);
    manager.setQuickCheckOnOpen(quickCheck);
    managers.add(manager);
    return manager;
  };

  try {
    TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hermes-storage-bench-"));
    process.env.PI_CODING_AGENT_DIR = TEMP_ROOT;
    modules = await loadModules();
    CLOSE_LOCKS = () => modules.AtomicLockCoordinator.closeHandles();
    baselineRss = sampleRss();

    // Memory write / read / search
    {
      const dir = path.join(TEMP_ROOT, "memory");
      fs.mkdirSync(dir, { recursive: true });
      const manager = openManager(dir);
      manager.getDb();
      const writeSamples = [];
      const projects = new Map();
      for (let i = 0; i < plan.memoryWrites; i++) {
        const project = `p-${i % 10}`;
        const started = performance.now();
        modules.addMemory(manager, `memory entry${i}token ${SENTINEL}`, "memory", project);
        writeSamples.push(performance.now() - started);
        projects.set(project, (projects.get(project) ?? 0) + 1);
        if (i % 64 === 0) sampleRss();
      }
      const stored = modules.getMemories(manager, { target: "memory" });
      record("write.count", stored.length === plan.memoryWrites);
      const readSamples = [];
      let readOk = true;
      for (let i = 0; i < plan.memoryReads; i++) {
        const project = `p-${i % 10}`;
        const started = performance.now();
        const rows = modules.getMemories(manager, { target: "memory", project });
        readSamples.push(performance.now() - started);
        if (rows.length !== (projects.get(project) ?? 0)) readOk = false;
        if (i % 128 === 0) sampleRss();
      }
      record("read.count", readOk);
      const searchSamples = [];
      let hits = 0;
      let searchOk = true;
      for (let i = 0; i < plan.memorySearches; i++) {
        const query = `entry${i % plan.memoryWrites}token`;
        const started = performance.now();
        const rows = modules.searchMemories(manager, query, { limit: 10 });
        searchSamples.push(performance.now() - started);
        hits += rows.length;
        if (rows.length === 0) searchOk = false;
        if (i % 32 === 0) sampleRss();
      }
      record("memorySearch.hits", searchOk && hits > 0);
      manager.close();
      output.metrics.write = summarize(writeSamples);
      output.metrics.read = { ...summarize(readSamples), count: stored.length };
      output.metrics.memorySearch = { ...summarize(searchSamples), hits };
      sampleRss();
    }

    // Session ingestion and search
    {
      const dir = path.join(TEMP_ROOT, "sessions");
      const filesDir = path.join(dir, "files");
      fs.mkdirSync(filesDir, { recursive: true });
      const files = [];
      for (let file = 0; file < plan.sessions; file++) {
        const filePath = path.join(filesDir, `session-${file}.jsonl`);
        const lines = [JSON.stringify({ type: "session", id: `bench-session-${file}`, timestamp: iso(0), cwd: "/work/bench-project" })];
        for (let m = 0; m < plan.messagesPerSession; m++) {
          lines.push(JSON.stringify({
            type: "message",
            id: `bench-session-${file}-msg-${m}`,
            timestamp: iso(file * plan.messagesPerSession + m + 1),
            message: {
              role: m % 2 === 0 ? "user" : "assistant",
              content: `session ${file} message ${m} session${file}token ${SENTINEL}`,
            },
          }));
        }
        fs.writeFileSync(filePath, `${lines.join("\n")}\n`);
        files.push(filePath);
      }
      const manager = openManager(dir);
      manager.getDb();
      let indexed = 0;
      let indexedFiles = 0;
      const started = performance.now();
      for (const file of files) {
        const result = modules.indexSessionFromFile(manager, file);
        if (result) { indexedFiles++; indexed += result.messagesIndexed; }
        sampleRss();
      }
      const totalMs = performance.now() - started;
      const expectedMessages = plan.sessions * plan.messagesPerSession;
      const indexedCount = modules.getIndexedMessageCount(manager);
      record("sessionIngestion.messages", indexedFiles === plan.sessions && indexed === expectedMessages && indexedCount === expectedMessages);
      let skipped = 0;
      const secondStarted = performance.now();
      for (const file of files) {
        const result = modules.indexSessionFromFile(manager, file);
        if (result?.skipped) skipped++;
      }
      const secondPassMs = performance.now() - secondStarted;
      record("sessionIngestion.secondPass", skipped === plan.sessions);
      const searchSamples = [];
      let hits = 0;
      let searchOk = true;
      for (let i = 0; i < plan.sessionSearches; i++) {
        const query = `session${i % plan.sessions}token`;
        const startedSearch = performance.now();
        const rows = modules.searchSessions(manager, query, { limit: 10 });
        searchSamples.push(performance.now() - startedSearch);
        hits += rows.length;
        if (rows.length === 0) searchOk = false;
        if (i % 32 === 0) sampleRss();
      }
      record("sessionSearch.hits", searchOk && hits > 0);
      manager.close();
      output.metrics.sessionIngestion = {
        files: plan.sessions,
        messages: indexed,
        totalMs: round(totalMs),
        messagesPerSec: totalMs > 0 ? round(indexed / (totalMs / 1000), 2) : 0,
        secondPassSkipped: skipped,
        secondPassMs: round(secondPassMs),
      };
      output.metrics.sessionSearch = { ...summarize(searchSamples), hits };
      sampleRss();
    }

    // Concurrent writer processes
    {
      const dir = path.join(TEMP_ROOT, "concurrent");
      fs.mkdirSync(dir, { recursive: true });
      const prime = openManager(dir);
      prime.getDb();
      prime.close();
      const started = performance.now();
      const results = await runWriters(dir, plan);
      const totalMs = performance.now() - started;
      const writes = results.reduce((sum, item) => sum + (item.writes ?? 0), 0);
      const busyErrors = results.reduce((sum, item) => sum + (item.busyErrors ?? 0), 0);
      const expectedWrites = plan.writers * plan.writerWrites;
      const verify = openManager(dir);
      const storedCount = verify.getStats().memories;
      verify.close();
      record("concurrentWriters.writes", results.every((item) => !item.error) && writes === expectedWrites && storedCount === expectedWrites);
      record("concurrentWriters.busy", busyErrors === 0);
      output.metrics.concurrentWriters = {
        processes: plan.writers,
        writes,
        totalMs: round(totalMs),
        writesPerSec: totalMs > 0 ? round(writes / (totalMs / 1000), 2) : 0,
        busyErrors,
      };
      sampleRss();
    }

    // Storage shutdown
    {
      const dir = path.join(TEMP_ROOT, "shutdown");
      fs.mkdirSync(dir, { recursive: true });
      const manager = openManager(dir);
      manager.getDb();
      for (let i = 0; i < plan.shutdownMemories; i++) {
        modules.addMemory(manager, `shutdown memory ${i} ${SENTINEL}`, "memory", null);
      }
      modules.indexSession(manager, parsedSession("bench-shutdown-session",
        Array.from({ length: plan.shutdownMessages }, (_, m) => `shutdown message ${m} ${SENTINEL}`)));
      const dbPath = manager.getPath();
      const walPath = `${dbPath}-wal`;
      const walSize = () => (fs.existsSync(walPath) ? fs.statSync(walPath).size : 0);
      const walBytesBefore = walSize();
      const started = performance.now();
      manager.close();
      const closeMs = performance.now() - started;
      const walBytesAfter = walSize();
      const reopen = openManager(dir);
      const stats = reopen.getStats();
      reopen.close();
      record("shutdown.wal", walBytesBefore > 0 && walBytesAfter === 0);
      record("shutdown.reopen", stats.memories === plan.shutdownMemories && stats.messages === plan.shutdownMessages && stats.sessions === 1);
      output.metrics.shutdown = {
        closeMs: round(closeMs),
        walBytesBefore,
        walBytesAfter,
        reopenMessages: stats.messages,
        reopenMemories: stats.memories,
      };
      sampleRss();
    }

    // Live indexing under a short external writer hold (#315)
    {
      const dir = path.join(TEMP_ROOT, "live-indexing");
      fs.mkdirSync(dir, { recursive: true });
      const manager = openManager(dir);
      manager.getDb();
      const messages = Array.from({ length: plan.liveMessages }, (_, i) => ({
        type: "message",
        id: `bench-live-msg-${i}`,
        timestamp: iso(i + 1),
        message: {
          role: i % 2 === 0 ? "user" : "assistant",
          content: `live message ${i} ${SENTINEL}`,
        },
      }));
      const snapshot = sessionSnapshot("bench-live-session", messages);
      const state = { inProgress: false, promise: null };
      let errors = 0;
      let scheduled = false;
      let elapsedMs = 0;
      let heartbeat = { maxGapMs: 0, ticks: 0 };
      await withLockChild(manager.getPath(), plan.liveHoldMs, async () => {
        const beat = createHeartbeat(HEARTBEAT_MS);
        const started = performance.now();
        try {
          scheduled = modules.scheduleLiveSessionIndex(manager, snapshot, {
            state,
            onError: () => { errors++; },
          });
          if (scheduled) await modules.waitForLiveSessionIndex(5000, state);
          elapsedMs = performance.now() - started;
          heartbeat = await beat.finish();
        } catch (error) {
          beat.stop();
          throw error;
        }
      });
      const stats = manager.getStats();
      manager.close();
      record("liveIndexing.messages", scheduled === true && stats.messages === plan.liveMessages);
      record("liveIndexing.errors", errors === 0);
      record("liveIndexing.measurements",
        Number.isFinite(elapsedMs) && elapsedMs >= 0
        && Number.isFinite(heartbeat.maxGapMs) && heartbeat.maxGapMs >= 0
        && heartbeat.ticks > 0);
      output.metrics.liveIndexing = {
        messages: stats.messages,
        holdMs: plan.liveHoldMs,
        delayMs: modules.sessionLiveIndexDelayMs,
        elapsedMs: round(elapsedMs),
        maxGapMs: heartbeat.maxGapMs,
        heartbeatIntervalMs: HEARTBEAT_MS,
        heartbeatTicks: heartbeat.ticks,
        errors,
      };
      sampleRss();
    }

    // Corruption recovery
    {
      const dir = path.join(TEMP_ROOT, "recovery-rebuilt");
      fs.mkdirSync(dir, { recursive: true });
      const seed = openManager(dir);
      seed.getDb();
      for (let i = 0; i < plan.recoveryMemories; i++) {
        modules.addMemory(seed, `recovery memory ${i} ${SENTINEL}`, "memory", null);
      }
      for (let s = 0; s < plan.recoverySessions; s++) {
        modules.indexSession(seed, parsedSession(`bench-recovery-session-${s}`,
          Array.from({ length: plan.recoveryMessagesPerSession }, (_, m) => `recovery message ${s} ${m} ${SENTINEL}`)));
      }
      const dbPath = seed.getPath();
      seed.close();
      corruptRecoverableIndexPage(modules.openSqliteDatabase, dbPath, "idx_messages_timestamp");
      const started = performance.now();
      const reopened = new modules.DatabaseManager(dir);
      managers.add(reopened);
      reopened.getDb();
      await reopened.waitForStartupIntegrityScan();
      const result = reopened.getLastRecovery();
      const rebuiltMs = performance.now() - started;
      const rebuiltBackups = Math.max(
        result?.backupPaths?.length ?? 0,
        fs.readdirSync(dir).filter((name) => name.startsWith("sessions.db.corrupt-")).length,
      );
      const rebuiltRows = result?.recoveredRows ?? {};
      record("recovery.rebuilt.strategy", result?.strategy === "rebuilt");
      record("recovery.rebuilt.rows",
        rebuiltRows.sessions === plan.recoverySessions
        && rebuiltRows.messages === plan.recoverySessions * plan.recoveryMessagesPerSession
        && rebuiltRows.memories === plan.recoveryMemories);
      record("recovery.rebuilt.backup", rebuiltBackups >= 1);
      reopened.close();

      const emptyDir = path.join(TEMP_ROOT, "recovery-empty");
      fs.mkdirSync(emptyDir, { recursive: true });
      fs.writeFileSync(path.join(emptyDir, "sessions.db"), "not a sqlite database".repeat(16));
      const emptyStarted = performance.now();
      const empty = new modules.DatabaseManager(emptyDir);
      managers.add(empty);
      empty.getDb();
      await empty.waitForStartupIntegrityScan();
      const emptyResult = empty.getLastRecovery();
      const emptyMs = performance.now() - emptyStarted;
      const emptyBackups = Math.max(
        emptyResult?.backupPaths?.length ?? 0,
        fs.readdirSync(emptyDir).filter((name) => name.startsWith("sessions.db.corrupt-")).length,
      );
      record("recovery.recreatedEmpty.strategy", emptyResult?.strategy === "recreated-empty");
      record("recovery.recreatedEmpty.backup", emptyBackups >= 1);
      empty.close();
      output.metrics.recovery = {
        rebuilt: {
          strategy: result?.strategy ?? "none",
          totalMs: round(rebuiltMs),
          recoveredRows: rebuiltRows,
          backupCount: rebuiltBackups,
        },
        recreatedEmpty: {
          strategy: emptyResult?.strategy ?? "none",
          totalMs: round(emptyMs),
          backupCount: emptyBackups,
        },
      };
      sampleRss();
    }

    // Event-loop delay under SQLite contention
    {
      const dir = path.join(TEMP_ROOT, "contention");
      fs.mkdirSync(dir, { recursive: true });
      const manager = openManager(dir);
      manager.getDb();
      const histogram = monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();
      await sleep(40);
      const baselineMaxMs = round(Number(histogram.max) / 1e6);
      histogram.reset();
      let probes = 0;
      const probeTimer = setInterval(() => { probes++; }, 5);
      let maxWriteWait = 0;
      try {
        for (let cycle = 0; cycle < plan.contentionCycles; cycle++) {
          await withLockChild(manager.getPath(), plan.contentionHoldMs, async () => {
            const started = performance.now();
            modules.addMemory(manager, `contention write ${cycle} ${SENTINEL}`, "memory", null);
            const wait = performance.now() - started;
            if (wait > maxWriteWait) maxWriteWait = wait;
          });
        }
        await sleep(25);
      } finally {
        clearInterval(probeTimer);
        histogram.disable();
      }
      const delayMs = (value) => {
        const num = Number(value);
        return Number.isFinite(num) && num >= 0 ? round(num / 1e6) : 0;
      };
      const p50Ms = delayMs(histogram.percentile(50));
      const p95Ms = delayMs(histogram.percentile(95));
      const p99Ms = delayMs(histogram.percentile(99));
      const maxMs = delayMs(histogram.max);
      const writeCount = modules.getMemories(manager, { target: "memory" }).length;
      record("contention.write", writeCount === plan.contentionCycles
        && Number.isFinite(maxWriteWait)
        && [baselineMaxMs, p50Ms, p95Ms, p99Ms, maxMs].every((value) => Number.isFinite(value) && value >= 0));
      manager.close();
      output.metrics.eventLoopDelay = {
        cycles: plan.contentionCycles,
        holdMs: plan.contentionHoldMs,
        writeWaitMs: round(maxWriteWait),
        probes,
        baselineMaxMs,
        p50Ms,
        p95Ms,
        p99Ms,
        maxMs,
      };
      sampleRss();
    }

    output.metrics.rss = {
      baselineBytes: baselineRss,
      peakBytes: peakRss,
      deltaBytes: Math.max(0, peakRss - baselineRss),
    };
    output.ok = output.failures.length === 0 && output.checks.every((check) => check.ok);
  } catch (error) {
    output.failures.push({ kind: "setup", message: rawError(error) });
  } finally {
    for (const manager of managers) { try { manager.close(); } catch { /* ignore */ } }
    if (CLOSE_LOCKS) { try { CLOSE_LOCKS(); } catch { /* ignore */ } }
    const active = [...ACTIVE_CHILDREN];
    for (const child of active) { try { child.kill("SIGKILL"); } catch { /* ignore */ } }
    await Promise.all(active.map((child) => child.exitCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      })));
    if (TEMP_ROOT) {
      const directory = TEMP_ROOT;
      let removed = false;
      let lastError = null;
      for (let attempt = 0; attempt < 3 && !removed; attempt++) {
        try {
          fs.rmSync(directory, { recursive: true, force: true });
          removed = !fs.existsSync(directory);
        } catch (error) {
          lastError = error;
        }
        if (!removed) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
      }
      if (removed) TEMP_ROOT = null;
      else output.failures.push({ kind: "cleanup", message: rawError(lastError ?? new Error("temp directory remained")) });
    }
    output.ok = output.failures.length === 0 && output.checks.every((check) => check.ok);
    if (budget) {
      for (const [metric, max] of Object.entries(budget)) {
        let value = output.metrics;
        for (const part of metric.split(".")) {
          if (value && typeof value === "object" && part in value) value = value[part];
          else { value = undefined; break; }
        }
        if (typeof value !== "number" || !Number.isFinite(value)) {
          output.failures.push({ kind: "budget", metric, message: `unknown metric: ${metric}` });
        } else if (value > max) {
          output.failures.push({ kind: "budget", metric, budget: max, observed: value, message: `budget exceeded: ${metric}` });
        }
      }
      output.ok = output.failures.length === 0 && output.checks.every((check) => check.ok);
    }
    emit(output);
  }
}

function installSignalCleanup() {
  const stop = (code) => () => {
    for (const child of ACTIVE_CHILDREN) { try { child.kill("SIGKILL"); } catch { /* ignore */ } }
    if (CLOSE_LOCKS) { try { CLOSE_LOCKS(); } catch { /* ignore */ } }
    if (TEMP_ROOT) { try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ } }
    process.exit(code);
  };
  process.once("SIGINT", stop(130));
  process.once("SIGTERM", stop(143));
}

if (process.argv[2] === "--child") {
  await runChild(process.argv.slice(3));
} else {
  installSignalCleanup();
  await main(process.argv.slice(2));
}
