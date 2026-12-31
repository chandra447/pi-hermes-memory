import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach } from "node:test";

import { MemoryStore } from "../../src/store/memory-store.js";
import {
  ENTRY_DELIMITER,
  DEFAULT_MEMORY_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  MEMORY_FILE,
} from "../../src/constants.js";
import type { MemoryConfig } from "../../src/types.js";
import { rmTestDir } from "../helpers/cleanup.js";

const TEST_MARKER = "[PUBLICATION-TEST]";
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

async function writeRaw(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf-8");
}

async function readEntries(filePath: string): Promise<string[]> {
  const raw = await readRaw(filePath);
  return raw.trim() ? raw.split(ENTRY_DELIMITER).map((entry) => entry.trim()).filter(Boolean) : [];
}

describe("verified memory publication", { concurrency: 1 }, () => {
  beforeEach(async () => {
    MEMORY_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "pi-publication-test-"));
    PROJECTS_DIR = path.join(MEMORY_DIR, "projects-memory");
    memoryPath = path.join(MEMORY_DIR, MEMORY_FILE);
  });

  afterEach(async () => {
    await rmTestDir(MEMORY_DIR);
  });

  it("accepts an external append before the first verification without replaying replace", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", "old note");
    const original = store["unlinkPublishedTempLink"].bind(store);
    store["unlinkPublishedTempLink"] = async (temporary: string) => {
      await original(temporary);
      await fs.appendFile(memoryPath, `${ENTRY_DELIMITER}external note`);
    };
    const result = await store.replace("memory", "old note", "new note");
    assert.equal(result.success, true, result.error);
    assert.deepEqual(store.getMemoryEntries(), ["new note", "external note"]);
  });

  it("retries a removal restored by an editor without losing the editor's unrelated entry", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", "keep this");
    await store.add("memory", "remove this");
    const before = await fs.readFile(memoryPath, "utf8");
    const publish = store["saveToDisk"].bind(store);
    let attempts = 0;
    store["saveToDisk"] = async target => {
      await publish(target);
      if (++attempts === 1) await fs.writeFile(memoryPath, `${before}${ENTRY_DELIMITER}editor note`);
    };

    const result = await store.remove("memory", "remove this");
    assert.equal(result.success, true, result.error);
    assert.equal(attempts, 2);
    await store.loadFromDisk();
    assert.deepEqual(store.getMemoryEntries(), ["keep this", "editor note"]);
  });

  it("never acknowledges an add overwritten before the final read and bounds attempts", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", `${TEST_MARKER} existing`);
    const existingRaw = await readRaw(memoryPath);

    let saves = 0;
    const observed: string[][] = [];
    const originalSave = (store as any).saveToDisk.bind(store);
    (store as any).saveToDisk = async (target: "memory") => {
      saves++;
      const result = await originalSave(target);
      await writeRaw(memoryPath, existingRaw);
      return result;
    };
    store.setMutationObserver(async (_target, entries) => {
      observed.push([...entries]);
      return null;
    });

    const result = await store.add("memory", `${TEST_MARKER} pending add`);

    assert.equal(result.success, false);
    assert.equal((result as any).error_code, "write_conflict");
    assert.match(result.error ?? "", /changed repeatedly/);
    assert.equal(saves, 3);
    assert.deepEqual(store.getMemoryEntries(), [`${TEST_MARKER} existing`]);
    assert.deepEqual(observed, [await readEntries(memoryPath)]);
  });

  it("rejects a verified state pushed over an enforced limit without publishing again", async () => {
    const store = new MemoryStore(makeConfig({ memoryCharLimit: 250 }));
    await store.loadFromDisk();
    await store.add("memory", `${TEST_MARKER} base`);
    await store.add("memory", `${TEST_MARKER} planned`);

    const originalSave = (store as any).saveToDisk.bind(store);
    let saves = 0;
    (store as any).saveToDisk = async (target: "memory") => {
      saves++;
      const result = await originalSave(target);
      const current = await readRaw(memoryPath);
      await writeRaw(memoryPath, `${current}${ENTRY_DELIMITER}${TEST_MARKER} extra ${"x".repeat(150)}`);
      return result;
    };
    const observed: string[][] = [];
    store.setMutationObserver(async (_target, entries) => {
      observed.push([...entries]);
      return null;
    });

    const result = await store.replace("memory", `${TEST_MARKER} planned`, `${TEST_MARKER} planned replacement`);

    assert.equal(result.success, false);
    assert.equal((result as any).error_code, "cap_exceeded");
    assert.match(result.error ?? "", /^Memory is at \d+\/250 chars after an external change; this update was not acknowledged\.$/);
    assert.equal(saves, 1);
    assert.deepEqual(observed, [await readEntries(memoryPath)]);
    assert.match(await readRaw(memoryPath), /planned replacement/);
    assert.match(await readRaw(memoryPath), /extra xxx/);
  });

  it("acknowledges a metadata-only external rewrite after publish without republishing", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", `${TEST_MARKER} original`);

    const originalSave = (store as any).saveToDisk.bind(store);
    let saves = 0;
    (store as any).saveToDisk = async (target: "memory") => {
      saves++;
      const result = await originalSave(target);
      const current = await readRaw(memoryPath);
      const rewritten = current.replace(/created=\d{4}-\d{2}-\d{2}/g, "created=2000-01-01");
      assert.notEqual(rewritten, current);
      await writeRaw(memoryPath, rewritten);
      return result;
    };

    const result = await store.replace("memory", `${TEST_MARKER} original`, `${TEST_MARKER} replacement`);

    assert.equal(result.success, true, result.error);
    assert.equal((result as any).error_code, undefined);
    assert.equal(result.message, "Entry replaced.");
    assert.equal(saves, 1);
    assert.match(await readRaw(memoryPath), /created=2000-01-01/);
    assert.deepEqual(store.getMemoryEntries(), [`${TEST_MARKER} replacement`]);
  });

  it("acknowledges a same-identity replacement after an unrelated metadata edit", async () => {
    const store = new MemoryStore(makeConfig());
    await fs.mkdir(MEMORY_DIR, { recursive: true });
    const originalRaw = `${TEST_MARKER} same identity <!-- created=2000-01-01, last=2000-01-01 -->`;
    await writeRaw(memoryPath, originalRaw);
    await store.loadFromDisk();

    const originalSave = (store as any).saveToDisk.bind(store);
    let saves = 0;
    (store as any).saveToDisk = async (target: "memory") => {
      saves++;
      const result = await originalSave(target);
      const current = await readRaw(memoryPath);
      const rewritten = current.replace(/created=\d{4}-\d{2}-\d{2}/g, "created=2000-01-02");
      assert.notEqual(rewritten, current);
      await writeRaw(memoryPath, rewritten);
      return result;
    };

    const result = await store.replace("memory", `${TEST_MARKER} same identity`, `${TEST_MARKER} same identity`);

    assert.equal(result.success, true, result.error);
    assert.equal(saves, 1);
    assert.match(await readRaw(memoryPath), /created=2000-01-02/);
  });

  it("keeps the in-flight plan isolated when the store reloads before writing", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", `${TEST_MARKER} existing`);

    const originalSave = (store as any).saveToDisk.bind(store);
    (store as any).saveToDisk = async (target: "memory") => {
      await store.loadFromDisk();
      return originalSave(target);
    };

    const result = await store.add("memory", `${TEST_MARKER} planned add`);

    assert.equal(result.success, true, result.error);
    assert.equal(result.entry_count, 2);
    const raw = await readRaw(memoryPath);
    assert.match(raw, /planned add/);
    assert.match(raw, /existing/);
  });

  it("replans a conflict from disk truth and preserves external edits", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", `${TEST_MARKER} existing`);
    const existingRaw = await readRaw(memoryPath);
    const externalEdit = `${TEST_MARKER} external edit`;

    const originalSave = (store as any).saveToDisk.bind(store);
    let saves = 0;
    (store as any).saveToDisk = async (target: "memory") => {
      saves++;
      const result = await originalSave(target);
      if (saves === 1) {
        await writeRaw(memoryPath, `${existingRaw}${ENTRY_DELIMITER}${externalEdit}`);
      }
      return result;
    };
    const observed: string[][] = [];
    store.setMutationObserver(async (_target, entries) => {
      observed.push([...entries]);
      return null;
    });

    const result = await store.add("memory", `${TEST_MARKER} planned add`);

    assert.equal(result.success, true, result.error);
    assert.equal(result.entry_count, 3);
    assert.equal(saves, 2);
    const raw = await readRaw(memoryPath);
    assert.match(raw, /external edit/);
    assert.match(raw, /planned add/);
    assert.deepEqual(observed, [await readEntries(memoryPath)]);
  });

  it("stops retrying with a cancelled code when aborted after a conflict", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", `${TEST_MARKER} existing`);
    const existingRaw = await readRaw(memoryPath);
    const controller = new AbortController();

    const originalSave = (store as any).saveToDisk.bind(store);
    let saves = 0;
    (store as any).saveToDisk = async (target: "memory") => {
      saves++;
      const result = await originalSave(target);
      if (saves === 1) {
        await writeRaw(memoryPath, existingRaw);
        controller.abort();
      }
      return result;
    };

    const result = await store.add("memory", `${TEST_MARKER} cancelled add`, controller.signal);

    assert.equal(result.success, false);
    assert.equal((result as any).error_code, "cancelled");
    assert.equal(result.error, "Memory mutation cancelled.");
    assert.equal(saves, 1);
    assert.equal(await readRaw(memoryPath), existingRaw);
  });

  it("verifies duplicate acknowledgements and retries when the file changes before finalization", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    const duplicate = `${TEST_MARKER} duplicate target`;
    await store.add("memory", duplicate);

    const originalRead = (store as any).readFileState.bind(store);
    let changed = false;
    (store as any).readFileState = async (filePath: string) => {
      const state = await originalRead(filePath);
      if (!changed && path.basename(filePath) === MEMORY_FILE) {
        changed = true;
        await writeRaw(memoryPath, `${TEST_MARKER} external replacement`);
      }
      return state;
    };
    const observed: string[][] = [];
    store.setMutationObserver(async (_target, entries) => {
      observed.push([...entries]);
      return null;
    });

    const result = await store.add("memory", duplicate);

    assert.equal(result.success, true, result.error);
    assert.equal(result.message, "Entry added.");
    assert.equal(result.entry_count, 2);
    const raw = await readRaw(memoryPath);
    assert.match(raw, /external replacement/);
    assert.match(raw, /duplicate target/);
    assert.deepEqual(observed, [await readEntries(memoryPath)]);
  });

  it("reconciles entries and observer when cancelled after a conflict", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", `${TEST_MARKER} existing`);
    const existingRaw = await readRaw(memoryPath);
    const controller = new AbortController();
    const originalSave = (store as any).saveToDisk.bind(store);
    let saves = 0;
    (store as any).saveToDisk = async (target: "memory") => {
      saves++;
      const result = await originalSave(target);
      if (saves === 1) {
        await writeRaw(memoryPath, existingRaw);
        controller.abort();
      }
      return result;
    };
    const observed: string[][] = [];
    store.setMutationObserver(async (_target, entries) => {
      observed.push([...entries]);
      return null;
    });

    const result = await store.add("memory", `${TEST_MARKER} cancelled optimistic add`, controller.signal);

    assert.equal(result.success, false);
    assert.equal((result as any).error_code, "cancelled");
    assert.equal(result.error, "Memory mutation cancelled.");
    assert.deepEqual(store.getMemoryEntries(), [`${TEST_MARKER} existing`]);
    assert.deepEqual(observed, [await readEntries(memoryPath)]);
  });

  it("rejects delimiter-containing writes before publishing", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", `${TEST_MARKER} seed`);
    const seedRaw = await readRaw(memoryPath);
    const split = `a${ENTRY_DELIMITER}b`;

    const addResult = await store.add("memory", split);
    assert.equal(addResult.success, false);
    assert.match(addResult.error ?? "", /delimiter/i);
    assert.equal(await readRaw(memoryPath), seedRaw);

    const replaceResult = await store.replace("memory", `${TEST_MARKER} seed`, split);
    assert.equal(replaceResult.success, false);
    assert.match(replaceResult.error ?? "", /delimiter/i);
    assert.equal(await readRaw(memoryPath), seedRaw);

    const planResult = await store.applyMutationPlan("memory", [
      { action: "replace", oldText: `${TEST_MARKER} seed`, content: split },
      { action: "add", content: split },
    ]);
    assert.equal(planResult.success, false);
    assert.match(planResult.error ?? "", /delimiter/i);
    assert.equal(await readRaw(memoryPath), seedRaw);

    const failureResult = await store.addFailure(split, { category: "failure", failureReason: split });
    assert.equal(failureResult.success, false);
    assert.match(failureResult.error ?? "", /delimiter/i);
    assert.equal(await readRaw(memoryPath), seedRaw);
    assert.deepEqual(store.getMemoryEntries(), [`${TEST_MARKER} seed`]);
  });

  it("does not publish stale entries when a retry plan is invalidated", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", `${TEST_MARKER} original`);
    const editorState = `${TEST_MARKER} editor rewrote the store`;

    const originalSave = (store as any).saveToDisk.bind(store);
    let saves = 0;
    (store as any).saveToDisk = async (target: "memory") => {
      saves++;
      const result = await originalSave(target);
      await writeRaw(memoryPath, editorState);
      return result;
    };
    const observed: string[][] = [];
    store.setMutationObserver(async (_target, entries) => {
      observed.push([...entries]);
      return null;
    });

    const result = await store.replace("memory", `${TEST_MARKER} original`, `${TEST_MARKER} replacement`);

    assert.equal(result.success, false);
    assert.match(result.error ?? "", /No entry matched/);
    assert.equal(saves, 1);
    assert.equal(await readRaw(memoryPath), editorState);
    assert.deepEqual(observed, [[editorState]]);
  });

  it("carries a cap_exceeded code for an enforced limit refusal", async () => {
    const store = new MemoryStore(makeConfig({ memoryCharLimit: 80 }));
    await store.loadFromDisk();

    const result = await store.add("memory", `${TEST_MARKER} ${"x".repeat(120)}`);

    assert.equal(result.success, false);
    assert.equal((result as any).error_code, "cap_exceeded");
    assert.match(result.error ?? "", /exceed the limit/);
    assert.equal(await readRaw(memoryPath), "");
  });
});
