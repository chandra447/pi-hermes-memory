import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface PercentileMetrics {
  ops: number;
  totalMs: number;
  opsPerSec: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

interface RecoveryResult {
  strategy: string;
  totalMs: number;
  backupCount: number;
  recoveredRows: Record<string, number>;
}

interface BenchmarkOutput {
  ok: boolean;
  schemaVersion: number;
  profile: string;
  plan: boolean;
  fixture: Record<string, number>;
  metrics: {
    write: PercentileMetrics;
    read: PercentileMetrics & { count: number };
    memorySearch: PercentileMetrics & { hits: number };
    sessionSearch: PercentileMetrics & { hits: number };
    sessionIngestion: { files: number; messages: number; secondPassSkipped: number };
    concurrentWriters: { processes: number; writes: number; busyErrors: number };
    shutdown: { walBytesBefore: number; walBytesAfter: number; reopenMessages: number; reopenMemories: number };
    liveIndexing: {
      messages: number;
      errors: number;
      holdMs: number;
      delayMs: number;
      elapsedMs: number;
      maxGapMs: number;
      heartbeatIntervalMs: number;
      heartbeatTicks: number;
    };
    recovery: { rebuilt: RecoveryResult; recreatedEmpty: RecoveryResult };
    eventLoopDelay: {
      holdMs: number;
      writeWaitMs: number;
      probes: number;
      baselineMaxMs: number;
      p50Ms: number;
      p95Ms: number;
      p99Ms: number;
      maxMs: number;
    };
    rss: { baselineBytes: number; peakBytes: number; deltaBytes: number };
  };
  checks: Array<{ name: string; ok: boolean }>;
  failures: Array<{ kind: string; metric?: string; budget?: number; observed?: number; message?: string }>;
}

interface BenchRun {
  status: number | null;
  stdout: string;
  stderr: string;
  runTmp: string;
  json: BenchmarkOutput | undefined;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(repoRoot, "scripts", "benchmark-storage.mjs");
const sentinel = "__BENCH_STORAGE_SENTINEL__";
const baseRoot = mkdtempSync(join(tmpdir(), "benchmark-storage-test-"));
const agentRoot = join(baseRoot, "sentinel-agent");
mkdirSync(agentRoot);
writeFileSync(join(agentRoot, "marker.txt"), "untouched\n");

function parseJson(text: string): BenchmarkOutput | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as BenchmarkOutput) : undefined;
  } catch {
    return undefined;
  }
}

function runBench(args: string[] = [], env: NodeJS.ProcessEnv = {}): BenchRun {
  const runTmp = mkdtempSync(join(baseRoot, "tmp-"));
  const result = spawnSync(process.execPath, ["--import", "tsx", script, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      TMPDIR: runTmp,
      TMP: runTmp,
      TEMP: runTmp,
      PI_CODING_AGENT_DIR: agentRoot,
      PI_TIMING: "",
      ...env,
    },
    encoding: "utf8",
    timeout: 120_000,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    runTmp,
    json: parseJson(result.stdout),
  };
}

function assertClean(tmp: string) {
  const leftover = readdirSync(tmp).filter((name) => name.startsWith("pi-hermes-storage-bench-"));
  assert.deepEqual(leftover, [], "disposable temp root must be removed");
}

function assertNonNegative(value: unknown, name: string) {
  assert.equal(typeof value, "number", `${name} must be numeric`);
  assert.ok(Number.isFinite(value as number) && (value as number) >= 0, `${name} must be finite and non-negative`);
}

function assertAllChecksPassed(json: BenchmarkOutput) {
  assert.equal(json.ok, true);
  assert.deepEqual(json.failures, []);
  assert.ok(Array.isArray(json.checks) && json.checks.length > 0);
  assert.ok(json.checks.every((check) => check.ok === true), "every correctness check must pass");
}

let quickCache: BenchRun | undefined;
function quick(): BenchRun {
  quickCache ??= runBench();
  return quickCache;
}

let timingCache: BenchRun | undefined;
function timingRun(): BenchRun {
  if (!timingCache) {
    const budget = join(baseRoot, "high-budget.json");
    writeFileSync(budget, JSON.stringify({ "write.ops": 1_000_000, "rss.peakBytes": 1e12 }));
    timingCache = runBench(["--budget-file", budget], { PI_TIMING: "1" });
  }
  return timingCache;
}

function requireJson(run: BenchRun): BenchmarkOutput {
  assert.ok(run.json, `expected JSON on stdout; stderr: ${run.stderr}`);
  return run.json;
}

after(() => {
  rmSync(baseRoot, { recursive: true, force: true });
});

describe("benchmark-storage", () => {
  it("Default quick profile runs isolated", () => {
    const run = quick();
    const json = requireJson(run);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(json.ok, true);
    assert.equal(json.profile, "quick");
    assert.equal(json.plan, false);
    assert.equal(json.schemaVersion, 1);
    assertClean(run.runTmp);
    assert.equal(readFileSync(join(agentRoot, "marker.txt"), "utf8"), "untouched\n");
  });

  it("Full profile plan uses larger fixtures", () => {
    const q = requireJson(quick());
    const plan = runBench(["--profile", "full", "--plan"]);
    const json = requireJson(plan);
    assert.equal(plan.status, 0, plan.stderr);
    assert.equal(json.ok, true);
    assert.equal(json.plan, true);
    assert.equal(json.profile, "full");
    assert.deepEqual(json.metrics, {});
    assert.ok(json.fixture.memories > q.fixture.memories);
    assert.ok(json.fixture.memoryWrites > q.fixture.memoryWrites);
    assert.ok(json.fixture.messages > q.fixture.messages);
    assert.ok(json.fixture.writerWrites > q.fixture.writerWrites);
    assertClean(plan.runTmp);
  });

  it("Invalid options fail before fixture creation", () => {
    for (const args of [
      ["--profile", "nope"],
      ["--unknown-option"],
    ]) {
      const run = runBench(args);
      const json = requireJson(run);
      assert.equal(run.status, 2, run.stderr);
      assert.equal(json.ok, false);
      assert.ok(json.failures.length > 0);
      assertClean(run.runTmp);
    }
    const malformed = join(baseRoot, "malformed-budget.json");
    writeFileSync(malformed, "{");
    const badBudget = runBench(["--budget-file", malformed]);
    const badJson = requireJson(badBudget);
    assert.equal(badBudget.status, 2);
    assert.equal(badJson.ok, false);
    assertClean(badBudget.runTmp);
  });

  it("Quick profile reports every storage surface", () => {
    const run = quick();
    const json = requireJson(run);
    assert.equal(run.status, 0, run.stderr);
    assertAllChecksPassed(json);
    assert.equal(json.metrics.recovery.rebuilt.strategy, "rebuilt");
    assert.equal(json.metrics.recovery.recreatedEmpty.strategy, "recreated-empty");
    assert.ok(json.metrics.recovery.rebuilt.backupCount >= 1);
    assert.ok(json.metrics.recovery.recreatedEmpty.backupCount >= 1);
  });

  it("Stored content never appears in output", () => {
    for (const run of [quick(), timingRun()]) {
      assert.ok(!run.stdout.includes(sentinel), "stdout leaked fixture content");
      assert.ok(!run.stderr.includes(sentinel), "stderr leaked fixture content");
    }
  });

  it("Existing timing diagnostics stay label-only", () => {
    const run = timingRun();
    const json = requireJson(run);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(json.ok, true);
    assert.match(run.stderr, /\[pi-hermes-memory timing\] database\.open: \d+ms/);
    assert.match(run.stderr, /\[pi-hermes-memory timing\] database\.checkpoint: \d+ms/);
    assert.ok(!run.stdout.includes(sentinel) && !run.stderr.includes(sentinel));
    assertClean(run.runTmp);
  });

  it("Write, read, and search counts are checked", () => {
    const { metrics } = requireJson(quick());
    assert.equal(metrics.write.ops, 250);
    assert.equal(metrics.read.ops, 500);
    assert.equal(metrics.read.count, 250);
    assert.equal(metrics.memorySearch.ops, 100);
    assert.ok(metrics.memorySearch.hits > 0);
    assert.equal(metrics.sessionSearch.ops, 50);
    assert.ok(metrics.sessionSearch.hits > 0);
  });

  it("Concurrent writers finish without busy failures", () => {
    const { metrics } = requireJson(quick());
    assert.equal(metrics.concurrentWriters.processes, 4);
    assert.equal(metrics.concurrentWriters.writes, 200);
    assert.equal(metrics.concurrentWriters.busyErrors, 0);
  });

  it("Session ingestion is idempotent on second pass", () => {
    const { metrics } = requireJson(quick());
    assert.equal(metrics.sessionIngestion.files, 8);
    assert.equal(metrics.sessionIngestion.messages, 320);
    assert.equal(metrics.sessionIngestion.secondPassSkipped, 8);
  });

  it("Shutdown truncates WAL and reopens intact", () => {
    const { metrics } = requireJson(quick());
    assert.ok(metrics.shutdown.walBytesBefore > 0);
    assert.equal(metrics.shutdown.walBytesAfter, 0);
    assert.ok(metrics.shutdown.reopenMessages > 0);
    assert.ok(metrics.shutdown.reopenMemories > 0);
  });

  it("Recovery reports strategies and recovered rows", () => {
    const { metrics } = requireJson(quick());
    const rebuilt = metrics.recovery.rebuilt;
    assert.equal(rebuilt.strategy, "rebuilt");
    assert.equal(rebuilt.recoveredRows.sessions, 2);
    assert.equal(rebuilt.recoveredRows.messages, 60);
    assert.equal(rebuilt.recoveredRows.memories, 50);
    assert.ok(rebuilt.backupCount >= 1);
    assert.equal(metrics.recovery.recreatedEmpty.strategy, "recreated-empty");
    assert.ok(metrics.recovery.recreatedEmpty.backupCount >= 1);
  });

  it("Contention write succeeds and delay is reported", () => {
    const { metrics } = requireJson(quick());
    const delay = metrics.eventLoopDelay;
    assert.ok(delay.holdMs > 0);
    assert.ok(delay.writeWaitMs >= 0);
    assert.ok(delay.probes > 0);
    assertNonNegative(delay.baselineMaxMs, "eventLoopDelay.baselineMaxMs");
    assertNonNegative(delay.p50Ms, "eventLoopDelay.p50Ms");
    assertNonNegative(delay.p95Ms, "eventLoopDelay.p95Ms");
    assertNonNegative(delay.p99Ms, "eventLoopDelay.p99Ms");
    assertNonNegative(delay.maxMs, "eventLoopDelay.maxMs");
  });

  it("Live indexing completes during an external writer hold", () => {
    const { metrics } = requireJson(quick());
    const live = metrics.liveIndexing;
    assert.equal(live.messages, 4);
    assert.equal(live.errors, 0);
    assert.ok(live.holdMs > 0);
    assert.equal(live.delayMs, 50);
    assertNonNegative(live.elapsedMs, "liveIndexing.elapsedMs");
    assertNonNegative(live.maxGapMs, "liveIndexing.maxGapMs");
    assert.ok(live.heartbeatIntervalMs > 0);
    assert.ok(live.heartbeatTicks > 0, "heartbeat must include at least the final tick");
  });

  it("RSS and latency samples are reported", () => {
    const { metrics } = requireJson(quick());
    assert.ok(metrics.rss.baselineBytes > 0);
    assert.ok(metrics.rss.peakBytes >= metrics.rss.baselineBytes);
    assert.ok(metrics.rss.deltaBytes >= 0);
    for (const group of [metrics.write, metrics.read, metrics.memorySearch, metrics.sessionSearch]) {
      assertNonNegative(group.totalMs, "group.totalMs");
      assertNonNegative(group.p50Ms, "group.p50Ms");
      assertNonNegative(group.p95Ms, "group.p95Ms");
      assertNonNegative(group.p99Ms, "group.p99Ms");
      assertNonNegative(group.opsPerSec, "group.opsPerSec");
    }
  });

  it("Budget breach fails with details", () => {
    const budget = join(baseRoot, "breach-budget.json");
    writeFileSync(budget, JSON.stringify({ "write.ops": 0 }));
    const run = runBench(["--budget-file", budget]);
    const json = requireJson(run);
    assert.equal(run.status, 2);
    assert.equal(json.ok, false);
    const failure = json.failures.find((entry) => entry.kind === "budget");
    assert.ok(failure, JSON.stringify(json.failures));
    assert.equal(failure.metric, "write.ops");
    assert.equal(failure.budget, 0);
    assert.equal(failure.observed, 250);
    assertClean(run.runTmp);
  });

  it("Unknown budget metric fails", () => {
    const budget = join(baseRoot, "unknown-budget.json");
    writeFileSync(budget, JSON.stringify({ "does.not.exist": 10 }));
    const run = runBench(["--budget-file", budget]);
    const json = requireJson(run);
    assert.equal(run.status, 2);
    assert.equal(json.ok, false);
    const failure = json.failures.find((entry) => entry.kind === "budget");
    assert.ok(failure, JSON.stringify(json.failures));
    assert.equal(failure.metric, "does.not.exist");
    assertClean(run.runTmp);
  });

  it("Passing run exits zero", () => {
    const run = timingRun();
    const json = requireJson(run);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(json.ok, true);
    assert.deepEqual(json.failures, []);
    assertClean(run.runTmp);
  });
});
