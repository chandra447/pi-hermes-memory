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
  MEMORY_LEDGER_STALE_FILE,
  MemoryLedgerAppendError,
  appendMemoryLedger,
  ensureMemoryLedgerKey,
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
    const key = await ensureMemoryLedgerKey(globalDir);
    const id = memoryEntryId(key, "memory", raw);
    await appendMemoryLedger(globalDir, [
      memoryLedgerRecord(key, "memory", "ack", raw, 1),
      memoryLedgerRecord(key, "memory", "remove", raw, 2),
      memoryLedgerRecord(key, "memory", "ack", raw, 3),
    ]);
    const state = await readMemoryLedger(globalDir);
    assert.equal(state.acknowledged.has(id), true);
    assert.equal(state.removed.has(id), false);
  });

  it("keys the ledger per directory and keeps the key out of the records", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", "use pnpm");
    const key = await fs.readFile(path.join(globalDir, ".memory-ledger.key"), "utf-8");
    assert.match(key.trim(), /^[0-9a-f]{64}$/);
    const raw = await fs.readFile(path.join(globalDir, MEMORY_LEDGER_FILE), "utf-8");
    assert.equal(raw.includes("use pnpm"), false);
    const state = await readMemoryLedger(globalDir);
    assert.equal(state.key?.toString("hex"), key.trim());
    assert.equal(state.acknowledged.has(memoryEntryId(state.key!, "memory", "use pnpm")), true);
  });

  it("reports no key when a directory never wrote a ledger", async () => {
    const state = await readMemoryLedger(globalDir);
    assert.equal(state.key, null);
    assert.equal(state.acknowledged.size, 0);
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
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "remove", `fresh-${randomUUID()}`)]);

    const rotated = await fs.stat(path.join(globalDir, MEMORY_LEDGER_ROTATED_FILE));
    const current = await fs.stat(path.join(globalDir, MEMORY_LEDGER_FILE));
    assert.ok(current.size < 4096, `current ledger should be small, got ${current.size}`);
    assert.ok(rotated.size > 0);
  });

  it("ignores malformed lines and stays readable", async () => {
    const raw = "survives";
    const key = await ensureMemoryLedgerKey(globalDir);
    await fs.writeFile(
      path.join(globalDir, MEMORY_LEDGER_FILE),
      `not json\n${JSON.stringify(memoryLedgerRecord(key, "memory", "ack", raw))}\n{"v":9}\n`,
      "utf-8",
    );
    const state = await readMemoryLedger(globalDir);
    assert.equal(state.acknowledged.has(memoryEntryId(key, "memory", raw)), true);
  });

  it("resolves by record time, not append order", async () => {
    const raw = "re-added before an older removal landed";
    const key = await ensureMemoryLedgerKey(globalDir);
    const id = memoryEntryId(key, "memory", raw);
    // The ack happened later but the removal was flushed last.
    await appendMemoryLedger(globalDir, [
      memoryLedgerRecord(key, "memory", "ack", raw, 2000),
      memoryLedgerRecord(key, "memory", "remove", raw, 1000),
    ]);
    const state = await readMemoryLedger(globalDir);
    assert.equal(state.acknowledged.has(id), true);
    assert.equal(state.removed.has(id), false);
  });

  it("skips the append instead of growing past the cap when rotation fails", async () => {
    const key = await ensureMemoryLedgerKey(globalDir);
    const filler = `${JSON.stringify({ v: 1, at: 1, op: "ack", target: "memory", id: "a".repeat(64) })}\n`;
    const growing = filler.repeat(Math.ceil(MEMORY_LEDGER_MAX_BYTES / filler.length));
    await fs.writeFile(path.join(globalDir, MEMORY_LEDGER_FILE), growing, "utf-8");
    // A directory in the rotated slot makes both rename attempts fail.
    await fs.mkdir(path.join(globalDir, MEMORY_LEDGER_ROTATED_FILE), { recursive: true });

    await assert.rejects(
      appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "remove", "fresh")]),
      /rotation failed/,
    );
    assert.equal((await fs.stat(path.join(globalDir, MEMORY_LEDGER_FILE))).size, growing.length);
  });

  it("names the identities of a skipped append, and heals them on a later one", async () => {
    const key = await ensureMemoryLedgerKey(globalDir);
    const removed = memoryLedgerRecord(key, "memory", "remove", "re-added after removal");
    await appendMemoryLedger(globalDir, [removed]);

    const filler = `${JSON.stringify({ v: 1, at: 1, op: "ack", target: "memory", id: "a".repeat(64) })}\n`;
    await fs.writeFile(path.join(globalDir, MEMORY_LEDGER_FILE), filler.repeat(Math.ceil(MEMORY_LEDGER_MAX_BYTES / filler.length)), "utf-8");
    await fs.mkdir(path.join(globalDir, MEMORY_LEDGER_ROTATED_FILE), { recursive: true });
    await assert.rejects(appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "ack", "re-added after removal")]));

    const stale = await readMemoryLedger(globalDir);
    assert.equal(stale.staleIds.has(removed.id), true, "the identity whose newest record did not land is named");
    assert.equal(stale.removed.has(removed.id), false, "its removal stops counting while the ledger is behind");

    await fs.rm(path.join(globalDir, MEMORY_LEDGER_ROTATED_FILE), { recursive: true, force: true });
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "ack", "re-added after removal", Date.now() + 1000)]);
    const healed = await readMemoryLedger(globalDir);
    assert.equal(healed.staleIds.size, 0, "a landed record for the identity clears the marker");
    assert.equal(healed.removed.has(removed.id), false);
  });

  it("keeps an uninterpretable marker instead of clearing it on the next append", async () => {
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "remove", "kept removals")]);
    const markerPath = path.join(globalDir, MEMORY_LEDGER_STALE_FILE);
    await fs.writeFile(markerPath, '{"at":123,"ids":["aaaa', "utf-8");
    assert.equal((await readMemoryLedger(globalDir)).staleGlobal, true);

    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "ack", "an unrelated entry")]);

    // "unknown scope" is not "nothing to keep": clearing it would re-trust every
    // removal the marker was suppressing.
    await assert.rejects(fs.access(markerPath).then(() => Promise.reject(new Error("marker was cleared"))));
    const after = await readMemoryLedger(globalDir);
    assert.equal(after.staleGlobal, true);
    assert.equal(after.removed.size, 0);
  });

  it("surfaces an append failure that is neither a key nor a rotation error", async () => {
    const key = await ensureMemoryLedgerKey(globalDir);
    await fs.rm(path.join(globalDir, MEMORY_LEDGER_FILE), { force: true });
    await fs.mkdir(path.join(globalDir, MEMORY_LEDGER_FILE), { recursive: true });

    await assert.rejects(
      appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "ack", "unwritable ledger")]),
      MemoryLedgerAppendError,
    );
    // The marker is the only durable signal, so it must exist too.
    const marker = JSON.parse(await fs.readFile(path.join(globalDir, MEMORY_LEDGER_STALE_FILE), "utf-8")) as { ids: string[] };
    assert.equal(marker.ids.length, 1);
  });

  it("never narrows a marker scope when it records another failure", async () => {
    const key = await ensureMemoryLedgerKey(globalDir);
    await appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "remove", "still untrusted")]);
    const markerPath = path.join(globalDir, MEMORY_LEDGER_STALE_FILE);
    await fs.writeFile(markerPath, '{"at":123,"ids":["aaaa', "utf-8");

    // A later failure rewrites the marker from the ids it can name; it must keep
    // the unparsable marker's global scope instead of re-trusting removals.
    await fs.rm(path.join(globalDir, MEMORY_LEDGER_FILE), { force: true });
    await fs.mkdir(path.join(globalDir, MEMORY_LEDGER_FILE), { recursive: true });
    await assert.rejects(appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "ack", "another entry")]));

    const marker = JSON.parse(await fs.readFile(markerPath, "utf-8")) as { global: boolean };
    assert.equal(marker.global, true);
    assert.equal((await readMemoryLedger(globalDir)).staleGlobal, true);
  });

  it("keeps one marker read per failure so a concurrent write cannot be split", async () => {
    const key = await ensureMemoryLedgerKey(globalDir);
    const markerPath = path.join(globalDir, MEMORY_LEDGER_STALE_FILE);
    // A global marker with one named id: both survive the rewrite, which is only
    // true if the merge and the scope come from the same read.
    await fs.writeFile(markerPath, JSON.stringify({ at: 5, ids: ["keep-me"], global: true }), "utf-8");
    await fs.rm(path.join(globalDir, MEMORY_LEDGER_FILE), { force: true });
    await fs.mkdir(path.join(globalDir, MEMORY_LEDGER_FILE), { recursive: true });

    await assert.rejects(appendMemoryLedger(globalDir, [memoryLedgerRecord(key, "memory", "ack", "new failure")]));

    const marker = JSON.parse(await fs.readFile(markerPath, "utf-8")) as { ids: string[]; global: boolean };
    assert.equal(marker.global, true);
    assert.equal(marker.ids.includes("keep-me"), true, "the earlier id is not dropped by a second read");
  });
});
