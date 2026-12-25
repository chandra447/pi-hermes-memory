import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { describe, it, beforeEach, afterEach } from "node:test";

import { MemoryStore } from "../../src/store/memory-store.js";
import { runRecoveryMaintenance } from "../../src/store/recovery-maintenance.js";
import {
  MEMORY_LEDGER_FILE,
  MEMORY_LEDGER_KEY_FILE,
  appendMemoryLedger,
  ensureMemoryLedgerKey,
  memoryLedgerRecord,
} from "../../src/store/entry-ledger.js";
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

  it("keeps the copy of an entry the tool evicted for capacity", async () => {
    const evicted = "dropped by the size policy";
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "evict", evicted)]);
    const artifact = retiredPath(1000);
    await writeArtifact(artifact, evicted, 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.equal(result.absentEntryArtifactsRetained, 1, "an eviction is not a decision, so the copy is kept");
    assert.equal(await fs.readFile(artifact, "utf-8"), evicted);
  });

  it("retains a mixed artifact that holds an unrecorded entry beside a removed one", async () => {
    const removed = "deliberately removed";
    const lost = "no record at all";
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "remove", removed)]);
    const artifact = retiredPath(1000);
    await writeArtifact(artifact, `${removed}\n---\n${lost}`, 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    // `.some` over the absent entries is the predicate: one unexplained entry keeps
    // the artifact even when its neighbour was removed on purpose.
    assert.equal(result.absentEntryArtifactsRetained, 1);
    assert.equal(await fs.readFile(artifact, "utf-8"), `${removed}\n---\n${lost}`);
  });

  it("compares a linked USER.md under the user target, not the memory target", async () => {
    const shared = path.join(globalDir, "shared-advice.md");
    await fs.writeFile(shared, "present user entry", "utf-8");
    await fs.rm(path.join(globalDir, USER_FILE), { force: true });
    await fs.symlink(shared, path.join(globalDir, USER_FILE));
    // Snapshots sit beside the canonical file, so their names follow its basename.
    for (let index = 0; index < 32; index++) {
      await writeArtifact(retiredPath(index, "shared-advice.md"), "present user entry", (index + 2) * 1000);
    }
    const text = "advice that only the user file holds";
    const key = await ensureMemoryLedgerKey(globalDir);
    // A memory-side removal of the same text must not explain the user file's absence.
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "remove", text)]);
    const artifact = retiredPath(1000, "shared-advice.md");
    await writeArtifact(artifact, text, 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.equal(result.absentEntryArtifactsRetained, 1);
    assert.equal(await fs.readFile(artifact, "utf-8"), text);
  });

  it("keeps copies while the ledger says a record did not land", async () => {
    const removed = "removed, but the revoke may have been skipped";
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "remove", removed)]);
    const id = createHmac("sha256", key).update(JSON.stringify(["memory", JSON.stringify([removed, null])])).digest("hex");
    await fs.writeFile(
      path.join(globalDir, ".memory-ledger.stale"),
      JSON.stringify({ at: Date.now(), ids: [id], global: false }),
      "utf-8",
    );
    const artifact = retiredPath(1000);
    await writeArtifact(artifact, removed, 60_000);

    const result = await runRecoveryMaintenance({ config: makeConfig(), globalDir });

    assert.equal(result.absentEntryArtifactsRetained, 1, "a removal whose revoke may be missing cannot prune");
    assert.equal(await fs.readFile(artifact, "utf-8"), removed);
  });

  it("records a capacity eviction as evict, never as a deliberate removal", async () => {
    const store = new MemoryStore({ ...makeConfig(), memoryCharLimit: 260, memoryOverflowStrategy: "fifo-evict" });
    await fs.writeFile(path.join(globalDir, MEMORY_FILE), "", "utf-8");
    await store.loadFromDisk();
    assert.equal((await store.add("memory", "first older entry")).success, true);

    const result = await store.add("memory", `big replacement ${"x".repeat(180)}`);

    assert.equal(result.success, true);
    assert.match(result.message ?? "", /Rotated 1 older/);
    const records = (await fs.readFile(path.join(globalDir, MEMORY_LEDGER_FILE), "utf-8"))
      .trim().split("\n").map((line) => JSON.parse(line) as { op: string });
    const nonAck = records.filter((record) => record.op !== "ack");
    assert.deepEqual(nonAck.map((record) => record.op), ["evict"]);
  });

  it("records a consolidation replace as an evict plus an acknowledgement", async () => {
    const store = new MemoryStore(makeConfig());
    await fs.writeFile(path.join(globalDir, MEMORY_FILE), "", "utf-8");
    await store.loadFromDisk();
    assert.equal((await store.add("memory", "fact one to merge")).success, true);
    assert.equal((await store.add("memory", "fact two to merge")).success, true);
    const snapshot = await store.readTargetForConsolidation("memory");
    const outcome = await store.commitConsolidationEdits("memory", [
      { action: "replace", oldText: snapshot.entries[0], content: "merged fact one and two" },
      { action: "remove", oldText: snapshot.entries[1] },
    ], {
      presentedEntries: store.getMemoryEntries(),
      cursor: 0,
      nextCursor: () => 0,
      nextBatchChars: 800,
      nextFastSuccesses: 0,
      expectedRevision: snapshot.revision,
    });

    assert.equal(outcome.ok, true);
    const records = (await fs.readFile(path.join(globalDir, MEMORY_LEDGER_FILE), "utf-8"))
      .trim().split("\n").map((line) => JSON.parse(line) as { op: string });
    // Two originals dropped by the tool, one new identity acknowledged.
    assert.deepEqual(records.filter((record) => record.op === "evict").length, 2);
    assert.deepEqual(records.filter((record) => record.op === "ack").length, 3);
  });

  it("warns instead of silently disabling the ledger when the key is unusable", async () => {
    await fs.writeFile(path.join(globalDir, MEMORY_LEDGER_KEY_FILE), "not-a-hex-key", "utf-8");
    const store = new MemoryStore(makeConfig());
    await fs.writeFile(path.join(globalDir, MEMORY_FILE), "", "utf-8");
    await store.loadFromDisk();

    const result = await store.add("memory", "written while the key is broken");

    assert.equal(result.success, true, "the memory write still lands");
    assert.match((result.warnings ?? []).join(" "), /Entry ledger unavailable/, "the operator is told the feature is off");
    assert.equal(
      await fs.readFile(path.join(globalDir, MEMORY_LEDGER_KEY_FILE), "utf-8"),
      "not-a-hex-key",
      "a broken key is reported, never silently replaced",
    );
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

  it("still reports a landed add when the ledger append itself fails", async () => {
    // The publish has already happened: a ledger failure must not turn it into a
    // failed mutation, which is the one promise design.md makes about this path.
    const store = new MemoryStore(makeConfig());
    await fs.writeFile(path.join(globalDir, MEMORY_FILE), "", "utf-8");
    await store.loadFromDisk();
    await fs.rm(path.join(globalDir, MEMORY_LEDGER_FILE), { force: true });
    await fs.mkdir(path.join(globalDir, MEMORY_LEDGER_FILE), { recursive: true });

    const result = await store.add("memory", "landed write with a broken ledger");

    assert.equal(result.success, true, "the mutation still resolves");
    assert.match((result.warnings ?? []).join(" "), /Entry ledger/, "and says the record did not land");
    assert.match(await fs.readFile(path.join(globalDir, MEMORY_FILE), "utf-8"), /landed write with a broken ledger/);
  });
});
