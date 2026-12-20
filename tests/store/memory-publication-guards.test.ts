import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, beforeEach, afterEach } from "node:test";

import { MemoryStore } from "../../src/store/memory-store.js";
import { MEMORY_LEDGER_FILE, MEMORY_LEDGER_KEY_FILE } from "../../src/store/entry-ledger.js";
import { runRecoveryMaintenance } from "../../src/store/recovery-maintenance.js";
import {
  ENTRY_DELIMITER,
  DEFAULT_MEMORY_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  MEMORY_FILE,
} from "../../src/constants.js";
import type { MemoryConfig } from "../../src/types.js";
import { rmTestDir } from "../helpers/cleanup.js";

const TEST_MARKER = "[PUBLICATION-GUARD-TEST]";
const MAX_BYTES = 64 * 1024 * 1024;
let TMP_DIR = "";
let MEMORY_DIR = "";
let PROJECTS_DIR = "";
let memoryPath = "";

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
    memoryDir: MEMORY_DIR,
    projectsMemoryDir: PROJECTS_DIR,
    ...overrides,
  };
}

async function readRaw(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch {
    return "";
  }
}

async function writeRaw(filePath: string, content: string, ageMs = 0): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf-8");
  if (ageMs > 0) {
    const stale = new Date(Date.now() - ageMs);
    await fs.utimes(filePath, stale, stale);
  }
}

describe("memory publication guardrails", { concurrency: 1 }, () => {
  beforeEach(async () => {
    TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "pi-publication-guard-"));
    MEMORY_DIR = path.join(TMP_DIR, "memory");
    PROJECTS_DIR = path.join(TMP_DIR, "projects-memory");
    memoryPath = path.join(MEMORY_DIR, MEMORY_FILE);
  });

  afterEach(async () => {
    await rmTestDir(TMP_DIR);
  });

  it("constructs without I/O and a successful mutation writes only the entry ledger", async () => {
    const store = new MemoryStore(makeConfig());
    await assert.rejects(fs.stat(MEMORY_DIR), (error: NodeJS.ErrnoException) => error.code === "ENOENT");

    await fs.mkdir(MEMORY_DIR, { recursive: true });
    await store.loadFromDisk();
    const first = await store.add("memory", `${TEST_MARKER} first entry`);
    assert.equal(first.success, true, first.error);
    const expected = [MEMORY_LEDGER_FILE, MEMORY_LEDGER_KEY_FILE, MEMORY_FILE].sort();
    assert.deepEqual((await fs.readdir(MEMORY_DIR)).sort(), expected);

    await store.maintainRecoveryFiles();
    assert.deepEqual((await fs.readdir(MEMORY_DIR)).sort(), expected);
  });

  it("does not read artifact contents while retention is within its limits", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", `${TEST_MARKER} first entry`);
    await store.add("memory", `${TEST_MARKER} second entry`);
    const artifacts = (await fs.readdir(MEMORY_DIR)).filter((name) => name.includes(".recovery-"));
    assert.ok(artifacts.length > 0);

    let artifactReads = 0;
    (store as any).artifactHasAbsentEntry = async () => {
      artifactReads++;
      return false;
    };
    const result = await store.add("memory", `${TEST_MARKER} third entry`);
    assert.equal(result.success, true, result.error);
    assert.equal(artifactReads, 0, "retention must not inspect artifact contents while within limits");
  });

  it("skips artifacts larger than the existing 64 MiB byte budget when inspecting", async () => {
    const live = `${TEST_MARKER} live present`;
    await writeRaw(memoryPath, live);
    const hugePath = path.join(MEMORY_DIR, `.${MEMORY_FILE}.retired-${Date.now()}-${randomUUID()}`);
    await writeRaw(hugePath, `${TEST_MARKER} huge absent entry`);
    await fs.truncate(hugePath, MAX_BYTES + 1);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir: MEMORY_DIR });

    await assert.rejects(fs.stat(hugePath), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    assert.equal((result as any).absentEntryArtifactsDropped, 0);
  });

  it("keeps timing output content-free under PI_TIMING=1", async () => {
    const previousTiming = process.env.PI_TIMING;
    process.env.PI_TIMING = "1";
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((value) => String(value)).join(" "));
    };
    try {
      await writeRaw(memoryPath, `${TEST_MARKER} live present`);
      const absentPath = path.join(MEMORY_DIR, `.${MEMORY_FILE}.retired-${Date.now()}-${randomUUID()}`);
      await writeRaw(absentPath, `${TEST_MARKER} absent entry`, 31 * 24 * 60 * 60 * 1000);
      const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir: MEMORY_DIR });
      const store = new MemoryStore(makeConfig());
      await store.loadFromDisk();
      const originalSave = (store as any).saveToDisk.bind(store);
      (store as any).saveToDisk = async (target: "memory") => {
        const saved = await originalSave(target);
        await writeRaw(memoryPath, `${TEST_MARKER} live present`);
        return saved;
      };
      const conflict = await store.add("memory", `${TEST_MARKER} conflict entry`);

      for (const line of logged) {
        assert.match(line, /^\[pi-hermes-memory timing\] [^:]+: \d+ms$/);
        assert.equal(line.includes(TEST_MARKER), false);
      }
      assert.equal(JSON.stringify(result).includes(TEST_MARKER), false);
      assert.equal((conflict.error ?? "").includes(TEST_MARKER), false);
      assert.equal(JSON.stringify(conflict).includes(TEST_MARKER), false);
      assert.equal(await readRaw(absentPath), "");
    } finally {
      console.error = originalError;
      if (previousTiming === undefined) delete process.env.PI_TIMING;
      else process.env.PI_TIMING = previousTiming;
    }
  });
});
