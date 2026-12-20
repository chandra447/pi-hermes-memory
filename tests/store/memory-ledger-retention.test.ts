import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, beforeEach, afterEach } from "node:test";

import { MemoryStore } from "../../src/store/memory-store.js";
import { runRecoveryMaintenance } from "../../src/store/recovery-maintenance.js";
import { appendMemoryLedger, ensureMemoryLedgerKey, memoryLedgerRecord } from "../../src/store/entry-ledger.js";
import {
  DEFAULT_MEMORY_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  MEMORY_FILE,
  USER_FILE,
} from "../../src/constants.js";
import type { MemoryConfig } from "../../src/types.js";
import { rmTestDir } from "../helpers/cleanup.js";

let TMP_DIR = "";
let globalDir = "";
let projectsRoot = "";

function makeConfig(): MemoryConfig {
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
  };
}

function retiredPath(index = 0, fileName = MEMORY_FILE): string {
  return path.join(globalDir, `.${fileName}.retired-${Date.now() + index}-${randomUUID()}`);
}

async function writeArtifact(filePath: string, content: string, ageMs = 0): Promise<void> {
  await fs.writeFile(filePath, content, "utf-8");
  if (ageMs > 0) {
    const stale = new Date(Date.now() - ageMs);
    await fs.utimes(filePath, stale, stale);
  }
}

describe("retention classification from the entry ledger", { concurrency: 1 }, () => {
  beforeEach(async () => {
    TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ledger-retention-test-"));
    globalDir = path.join(TMP_DIR, "global");
    projectsRoot = path.join(TMP_DIR, "projects-memory");
    await fs.mkdir(globalDir, { recursive: true });
    await fs.mkdir(projectsRoot, { recursive: true });
    await fs.writeFile(path.join(globalDir, MEMORY_FILE), "present live entry", "utf-8");
    for (let index = 0; index < 32; index++) {
      await writeArtifact(retiredPath(index), "present live entry", (index + 2) * 1000);
    }
  });

  afterEach(async () => {
    await rmTestDir(TMP_DIR);
  });

  it("prunes an artifact whose only absent entry was deliberately removed", async () => {
    const removed = "deliberately removed";
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "remove", removed)]);
    const artifact = retiredPath(1000);
    await writeArtifact(artifact, removed, 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.deepEqual(result.failedStores, []);
    assert.equal(result.absentEntryArtifactsRetained, 0);
    assert.equal(result.absentEntryArtifactsDropped, 0);
    await assert.rejects(fs.access(artifact));
  });

  it("still prefers an artifact holding an acknowledged entry the ledger never removed", async () => {
    const lost = "acknowledged and lost";
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "ack", lost)]);
    const artifact = retiredPath(1000);
    await writeArtifact(artifact, lost, 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.deepEqual(result.failedStores, []);
    assert.equal(result.absentEntryArtifactsRetained, 1);
    assert.equal(await fs.readFile(artifact, "utf-8"), lost);
  });

  it("classifies USER snapshots under the user target, not memory", async () => {
    await fs.writeFile(path.join(globalDir, USER_FILE), "present user entry", "utf-8");
    for (let index = 0; index < 32; index++) {
      await writeArtifact(retiredPath(index, USER_FILE), "present user entry", (index + 2) * 1000);
    }
    const lost = retiredPath(1000, USER_FILE);
    await writeArtifact(lost, "user entry absent from live and ledger", 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.deepEqual(result.failedStores, []);
    assert.equal(result.absentEntryArtifactsRetained, 1);
    assert.equal(await fs.readFile(lost, "utf-8"), "user entry absent from live and ledger");
  });

  it("applies a recorded USER removal instead of treating it as absent", async () => {
    await fs.writeFile(path.join(globalDir, USER_FILE), "present user entry", "utf-8");
    for (let index = 0; index < 32; index++) {
      await writeArtifact(retiredPath(index, USER_FILE), "present user entry", (index + 2) * 1000);
    }
    const removed = "user entry deleted on purpose";
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "user", "remove", removed)]);
    const artifact = retiredPath(1000, USER_FILE);
    await writeArtifact(artifact, removed, 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.deepEqual(result.failedStores, []);
    assert.equal(result.absentEntryArtifactsRetained, 0);
    assert.equal(result.absentEntryArtifactsDropped, 0);
    await assert.rejects(fs.access(artifact));
  });

  it("re-reads the ledger when another session re-added an entry", async () => {
    const raw = "removed here, re-added elsewhere";
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", raw);
    await store.remove("memory", raw);
    const artifact = retiredPath(1000);
    await writeArtifact(artifact, raw, 60_000);

    // A second session re-adds the entry. This store's cached ledger still says
    // "removed", so the sweep has to notice the file changed.
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "ack", raw, Date.now() + 1000)]);
    const result = await store.maintainRecoveryFiles();

    assert.equal(result.absentEntryArtifactsRetained, 1);
    assert.equal(await fs.readFile(artifact, "utf-8"), raw);
  });

  it("keeps an entry that was re-added after its removal", async () => {
    const raw = "re-added entry";
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [
      memoryLedgerRecord(key, "memory", "remove", raw, 1),
      memoryLedgerRecord(key, "memory", "ack", raw, 2),
    ]);
    const artifact = retiredPath(1000);
    await writeArtifact(artifact, raw, 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.equal(result.absentEntryArtifactsRetained, 1);
    assert.equal(await fs.readFile(artifact, "utf-8"), raw);
  });
});
