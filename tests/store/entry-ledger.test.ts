import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, beforeEach, afterEach } from "node:test";

import { MemoryStore } from "../../src/store/memory-store.js";
import {
  MEMORY_LEDGER_FILE,
  MEMORY_LEDGER_MAX_BYTES,
  MEMORY_LEDGER_ROTATED_FILE,
  appendMemoryLedger,
  memoryLedgerRecord,
  readMemoryLedger,
} from "../../src/store/entry-ledger.js";
import { memoryEntryId } from "../../src/store/memory-artifacts.js";
import {
  DEFAULT_MEMORY_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  MEMORY_FILE,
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

async function liveEntries(): Promise<string[]> {
  const content = await fs.readFile(path.join(globalDir, MEMORY_FILE), "utf-8").catch(() => "");
  return content.trim() ? content.split("\n§\n") : [];
}

describe("entry ledger", { concurrency: 1 }, () => {
  beforeEach(async () => {
    TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ledger-test-"));
    globalDir = path.join(TMP_DIR, "global");
    projectsRoot = path.join(TMP_DIR, "projects-memory");
    await fs.mkdir(globalDir, { recursive: true });
    await fs.mkdir(projectsRoot, { recursive: true });
  });

  afterEach(async () => {
    await rmTestDir(TMP_DIR);
  });

  it("records an acknowledged add and a deliberate removal as hashes only", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    assert.equal((await store.add("memory", "keep this")).success, true);
    assert.equal((await store.add("memory", "remove this")).success, true);
    assert.equal((await store.remove("memory", "remove this")).success, true);

    const state = await readMemoryLedger(globalDir);
    assert.equal(state.acknowledged.size, 1);
    assert.equal(state.removed.size, 1);

    const raw = await fs.readFile(path.join(globalDir, MEMORY_LEDGER_FILE), "utf-8");
    assert.match(raw, /"op":"ack"/);
    assert.match(raw, /"op":"remove"/);
    for (const entry of await liveEntries()) {
      assert.equal(raw.includes(entry), false, "ledger must not copy entry text");
    }
  });

  it("uses the final record for an identity, so a re-add clears a removal", async () => {
    const raw = "re-added later";
    const id = memoryEntryId("memory", raw);
    await appendMemoryLedger(globalDir, [
      memoryLedgerRecord("memory", "ack", raw, 1),
      memoryLedgerRecord("memory", "remove", raw, 2),
      memoryLedgerRecord("memory", "ack", raw, 3),
    ]);
    const state = await readMemoryLedger(globalDir);
    assert.equal(state.acknowledged.has(id), true);
    assert.equal(state.removed.has(id), false);
  });

  it("records nothing for a failed mutation", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    const result = await store.replace("memory", "no such entry", "replacement");
    assert.equal(result.success, false);
    await assert.rejects(fs.access(path.join(globalDir, MEMORY_LEDGER_FILE)));
  });

  it("rotates one generation instead of growing without a bound", async () => {
    const filler = `${JSON.stringify({ v: 1, at: 1, op: "ack", target: "memory", id: "a".repeat(64) })}\n`;
    await fs.writeFile(
      path.join(globalDir, MEMORY_LEDGER_FILE),
      filler.repeat(Math.ceil(MEMORY_LEDGER_MAX_BYTES / filler.length)),
      "utf-8",
    );
    await appendMemoryLedger(globalDir, [memoryLedgerRecord("memory", "remove", `fresh-${randomUUID()}`)]);

    const rotated = await fs.stat(path.join(globalDir, MEMORY_LEDGER_ROTATED_FILE));
    const current = await fs.stat(path.join(globalDir, MEMORY_LEDGER_FILE));
    assert.ok(current.size < 4096, `current ledger should be small, got ${current.size}`);
    assert.ok(rotated.size > 0);
  });

  it("ignores malformed lines and stays readable", async () => {
    const raw = "survives";
    await fs.writeFile(
      path.join(globalDir, MEMORY_LEDGER_FILE),
      `not json\n${JSON.stringify(memoryLedgerRecord("memory", "ack", raw))}\n{"v":9}\n`,
      "utf-8",
    );
    const state = await readMemoryLedger(globalDir);
    assert.equal(state.acknowledged.has(memoryEntryId("memory", raw)), true);
  });
});
