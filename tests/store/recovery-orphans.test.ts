import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, beforeEach, afterEach } from "node:test";

import { MemoryStore } from "../../src/store/memory-store.js";
import { runRecoveryMaintenance } from "../../src/store/recovery-maintenance.js";
import {
  ENTRY_DELIMITER,
  DEFAULT_MEMORY_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  MEMORY_FILE,
} from "../../src/constants.js";
import type { MemoryConfig } from "../../src/types.js";
import { rmTestDir } from "../helpers/cleanup.js";

const TEST_MARKER = "[ORPHAN-RETENTION-TEST]";
const MAX_BYTES = 64 * 1024 * 1024;
let TMP_DIR = "";
let globalDir = "";
let projectsRoot = "";

function makeConfig(overrides?: Partial<MemoryConfig>): MemoryConfig {
  return {
    memoryMode: "legacy-inject",
    memoryCharLimit: DEFAULT_MEMORY_CHAR_LIMIT,
    userCharLimit: DEFAULT_USER_CHAR_LIMIT,
    projectCharLimit: 5000,
    nudgeInterval: 10,
    reviewEnabled: false,
    flushOnCompact: false,
    flushOnShutdown: false,
    flushMinTurns: 6,
    autoConsolidate: false,
    correctionDetection: false,
    failureInjectionEnabled: true,
    failureInjectionMaxAgeDays: 7,
    failureInjectionMaxEntries: 5,
    nudgeToolCalls: 15,
    memoryDir: globalDir,
    projectsMemoryDir: projectsRoot,
    ...overrides,
  };
}

function memoryPath(dir = globalDir): string {
  return path.join(dir, MEMORY_FILE);
}

function retiredPath(dir: string, index = 0): string {
  return path.join(dir, `.${MEMORY_FILE}.retired-${Date.now() + index}-${randomUUID()}`);
}

function conflictPath(dir: string, index = 0): string {
  return path.join(dir, `.${MEMORY_FILE}.conflict-local-${Date.now() + index}-${randomUUID()}`);
}

function recoveryPath(dir: string, index = 0): string {
  return path.join(dir, `.${MEMORY_FILE}.recovery-${Date.now() + index}-${randomUUID()}`);
}

async function writeRaw(filePath: string, content: string, ageMs = 0): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf-8");
  if (ageMs > 0) {
    const stale = new Date(Date.now() - ageMs);
    await fs.utimes(filePath, stale, stale);
  }
}

async function writePadded(filePath: string, content: string, size: number, ageMs = 0): Promise<void> {
  const padding = " ".repeat(Math.max(0, size - Buffer.byteLength(content)));
  await writeRaw(filePath, content + padding, ageMs);
}

async function artifactNames(dir: string, kind: "retired" | "conflict" | "recovery"): Promise<string[]> {
  const names = await fs.readdir(dir).catch(() => []);
  return names.filter((name) => name.startsWith(`.${MEMORY_FILE}.${kind}-`));
}

async function writePresentFillers(dir: string, count: number, content: string, ageStepMs = 1000): Promise<string[]> {
  const paths: string[] = [];
  for (let index = 0; index < count; index++) {
    const artifact = retiredPath(dir, index);
    await writeRaw(artifact, content, (index + 2) * ageStepMs);
    paths.push(artifact);
  }
  return paths;
}

describe("conservative absent-entry recovery retention", { concurrency: 1 }, () => {
  beforeEach(async () => {
    TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "pi-orphan-test-"));
    globalDir = path.join(TMP_DIR, "global");
    projectsRoot = path.join(TMP_DIR, "projects-memory");
    await fs.mkdir(globalDir, { recursive: true });
    await fs.mkdir(projectsRoot, { recursive: true });
  });

  afterEach(async () => {
    await rmTestDir(TMP_DIR);
  });

  it("prefers an older absent-entry artifact over a present-only artifact at the count cap", async () => {
    const live = `${TEST_MARKER} present live entry`;
    await writeRaw(memoryPath(), live, 0);
    await writePresentFillers(globalDir, 32, live);
    const absentPath = retiredPath(globalDir, 1000);
    await writeRaw(absentPath, `${TEST_MARKER} missing entry`, 1000 * 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.deepEqual(result.failedStores, []);
    assert.equal(result.storesMaintained, 1);
    assert.equal((result as any).absentEntryArtifactsRetained, 1);
    assert.equal((result as any).absentEntryArtifactsDropped, 0);
    assert.equal(await fs.readFile(absentPath, "utf-8"), `${TEST_MARKER} missing entry`);
    const retired = await artifactNames(globalDir, "retired");
    assert.equal(retired.length, 32);
    const stats = await Promise.all(retired.map((name) => fs.stat(path.join(globalDir, name))));
    assert.ok(stats.reduce((total, stat) => total + stat.size, 0) <= MAX_BYTES);
    assert.equal(await fs.readFile(memoryPath(), "utf-8"), live);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(TEST_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  it("keeps the 64 MiB cap while preferring an absent-entry artifact", async () => {
    const live = `${TEST_MARKER} present live entry`;
    await writeRaw(memoryPath(), live);
    const size = 2 * 1024 * 1024;
    for (let index = 0; index < 32; index++) {
      await writePadded(retiredPath(globalDir, index), live, size, (index + 2) * 1000);
    }
    const absentPath = retiredPath(globalDir, 1000);
    await writeRaw(absentPath, `${TEST_MARKER} missing byte artifact`, 1000 * 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.deepEqual(result.failedStores, []);
    assert.equal((result as any).absentEntryArtifactsRetained, 1);
    assert.equal((result as any).absentEntryArtifactsDropped, 0);
    await assert.doesNotReject(fs.stat(absentPath));
    const retired = await artifactNames(globalDir, "retired");
    const stats = await Promise.all(retired.map((name) => fs.stat(path.join(globalDir, name))));
    assert.ok(retired.length <= 32);
    assert.ok(stats.reduce((total, stat) => total + stat.size, 0) <= MAX_BYTES);
  });

  it("still enforces the 30-day age cap and reports dropped absent-entry artifacts", async () => {
    const live = `${TEST_MARKER} live entry`;
    await writeRaw(memoryPath(), live);
    const oldRetired = retiredPath(globalDir, 1);
    const oldConflict = conflictPath(globalDir, 2);
    const aged = 31 * 24 * 60 * 60 * 1000;
    await writeRaw(oldRetired, `${TEST_MARKER} absent retired`, aged);
    await writeRaw(oldConflict, `${TEST_MARKER} absent conflict`, aged);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    await assert.rejects(fs.stat(oldRetired), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    await assert.rejects(fs.stat(oldConflict), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    assert.equal((result as any).absentEntryArtifactsDropped, 2);
    assert.equal((result as any).absentEntryArtifactsRetained, 0);
    assert.equal(await fs.readFile(memoryPath(), "utf-8"), live);
  });

  it("never resurrects entries or creates a journal sidecar", async () => {
    const live = `${TEST_MARKER} present live entry`;
    await writeRaw(memoryPath(), live);
    await writePresentFillers(globalDir, 32, live);
    const absentPath = retiredPath(globalDir, 2000);
    await writeRaw(absentPath, `${TEST_MARKER} absent no restore`, 2000 * 60_000);
    const beforeNames = new Set(await fs.readdir(globalDir));

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.equal(await fs.readFile(memoryPath(), "utf-8"), live);
    assert.equal((await fs.readFile(absentPath, "utf-8")), `${TEST_MARKER} absent no restore`);
    const afterNames = await fs.readdir(globalDir);
    const added = afterNames.filter((name) => !beforeNames.has(name));
    assert.equal(added.some((name) => name.includes("publication") || name.includes("journal")), false);
    assert.equal((result as any).absentEntryArtifactsRetained, 1);
  });

  it("stops preferring an artifact whose only absent entry the ledger recorded as removed", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    const removedEntry = `${TEST_MARKER} deliberately removed`;
    await store.add("memory", removedEntry);
    await store.remove("memory", removedEntry);
    assert.doesNotMatch(await fs.readFile(memoryPath(), "utf-8"), /deliberately removed/);

    const live = `${TEST_MARKER} present live entry`;
    await writeRaw(memoryPath(), live);
    await writePresentFillers(globalDir, 32, live);
    const deliberateArtifact = retiredPath(globalDir, 5000);
    await writeRaw(deliberateArtifact, removedEntry, 5000 * 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.equal((result as any).absentEntryArtifactsRetained, 0);
    await assert.rejects(fs.stat(deliberateArtifact), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    assert.doesNotMatch(await fs.readFile(memoryPath(), "utf-8"), /deliberately removed/);
  });

  it("keeps legacy retention when no live file exists and creates no memory or journal file", async () => {
    for (let index = 0; index < 40; index++) {
      await writeRaw(recoveryPath(globalDir, index), `${TEST_MARKER} dormant recovery ${index}`, (index + 1) * 1000);
    }

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.deepEqual(result.failedStores, []);
    await assert.rejects(fs.stat(memoryPath()), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    const names = await fs.readdir(globalDir);
    assert.equal(names.some((name) => name.includes("publication") || name.includes("journal")), false);
    assert.ok((await artifactNames(globalDir, "recovery")).length <= 32);
    assert.equal(typeof (result as any).absentEntryArtifactsRetained, "number");
    assert.equal(typeof (result as any).absentEntryArtifactsDropped, "number");
  });

  it("isolates a failing store and reports typed failure records", async () => {
    const goodDir = path.join(projectsRoot, "good-project");
    const badDir = path.join(projectsRoot, "bad-project");
    await fs.mkdir(goodDir, { recursive: true });
    await fs.mkdir(badDir, { recursive: true });
    const original = (MemoryStore.prototype as any).maintainRecoveryFiles;
    (MemoryStore.prototype as any).maintainRecoveryFiles = async function (this: any) {
      if (this.config.memoryDir === badDir) throw new Error("injected maintenance failure");
      return original.call(this);
    };

    try {
      const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });
      assert.ok(result.failedStores.includes(badDir));
      assert.equal(result.failedStores.includes(goodDir), false);
      assert.equal(result.storesMaintained, 2);
      const failures = (result as any).failures;
      assert.ok(Array.isArray(failures));
      assert.deepEqual(failures.find((failure: any) => failure.path === badDir), {
        path: badDir,
        code: "maintenance_failed",
      });
      assert.equal(typeof (result as any).absentEntryArtifactsRetained, "number");
      assert.equal(typeof (result as any).absentEntryArtifactsDropped, "number");
    } finally {
      (MemoryStore.prototype as any).maintainRecoveryFiles = original;
    }
  });

  it("reports prune inspection failures as prune_failed", async () => {
    const live = `${TEST_MARKER} live entry`;
    await writeRaw(memoryPath(), live);
    const agedPath = retiredPath(globalDir, 7000);
    await writeRaw(agedPath, `${TEST_MARKER} absent aged entry`, 31 * 24 * 60 * 60 * 1000);
    const originalInspect = (MemoryStore.prototype as any).artifactHasAbsentEntry;
    (MemoryStore.prototype as any).artifactHasAbsentEntry = async () => {
      throw new Error("injected readdir EACCES");
    };

    try {
      const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });
      assert.ok(result.failedStores.includes(globalDir));
      assert.equal(result.storesMaintained, 0);
      assert.deepEqual(
        result.failures.find((failure: any) => failure.path === globalDir),
        { path: globalDir, code: "prune_failed" },
      );
    } finally {
      (MemoryStore.prototype as any).artifactHasAbsentEntry = originalInspect;
    }
  });

  it("prefers absent-entry artifacts during write-time pruning too", async () => {
    const live = `${TEST_MARKER} present live entry`;
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", live);
    // Replace the first entry so the live content is the common present entry.
    await writeRaw(memoryPath(), live);
    await store.loadFromDisk();
    await writePresentFillers(globalDir, 32, live);
    const absentPath = retiredPath(globalDir, 3000);
    await writeRaw(absentPath, `${TEST_MARKER} missing write-time entry`, 3000 * 60_000);

    const result = await store.add("memory", `${TEST_MARKER} next live entry`);

    assert.equal(result.success, true, result.error);
    assert.equal(await fs.readFile(absentPath, "utf-8"), `${TEST_MARKER} missing write-time entry`);
    const retired = await artifactNames(globalDir, "retired");
    assert.ok(retired.length <= 32);
    assert.match(await fs.readFile(memoryPath(), "utf-8"), /next live entry/);
  });
});
