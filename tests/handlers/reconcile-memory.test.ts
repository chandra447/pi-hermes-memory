import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { registerReconcileMemoryCommand } from "../../src/handlers/reconcile-memory.js";
import { MemoryStore } from "../../src/store/memory-store.js";
import {
  DEFAULT_MEMORY_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  MEMORY_FILE,
} from "../../src/constants.js";
import type { MemoryConfig } from "../../src/types.js";
import { rmTestDir } from "../helpers/cleanup.js";

function makeConfig(memoryDir: string, projectsMemoryDir: string): MemoryConfig {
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
    memoryDir,
    projectsMemoryDir,
  };
}

describe("/memory-reconcile command", { concurrency: 1 }, () => {
  it("notifies a read-only report and warns when an entry is unaccounted", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-reconcile-command-test-"));
    try {
      const globalDir = path.join(tmpDir, "global");
      const projectsRoot = path.join(tmpDir, "projects-memory");
      await fs.mkdir(globalDir, { recursive: true });
      await fs.mkdir(projectsRoot, { recursive: true });
      const store = new MemoryStore(makeConfig(globalDir, projectsRoot));
      await store.loadFromDisk();
      await store.add("memory", "live entry");
      await store.add("memory", "snapshot only entry");
      const live = await fs.readFile(path.join(globalDir, MEMORY_FILE), "utf-8");
      const surviving = live.split("\n§\n").filter((entry) => !entry.includes("snapshot only entry"));
      await fs.writeFile(path.join(globalDir, MEMORY_FILE), surviving.join("\n§\n"), "utf-8");
      await fs.writeFile(
        path.join(globalDir, `.${MEMORY_FILE}.recovery-${Date.now()}-c9a3c3c9-1111-4111-8111-111111111111`),
        "snapshot only entry",
        "utf-8",
      );

      const notifications: { message: string; level: string }[] = [];
      let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
      registerReconcileMemoryCommand(
        { registerCommand: (_name: string, options: { handler: typeof handler }) => { handler = options.handler; } } as never,
        makeConfig(globalDir, projectsRoot),
        globalDir,
      );
      assert.ok(handler, "command registered");
      await handler("", { ui: { notify: (message: string, level: string) => notifications.push({ message, level }) } });

      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].level, "warning");
      const message = notifications[0].message;
      assert.match(message, /Memory Reconcile/);
      assert.match(message, /Snapshot-only entries: 1/);
      assert.match(message, /Unaccounted \(acknowledged, no recorded removal\): 1/);
      assert.match(message, /snapshot only entry/);
      assert.match(message, /Nothing was re-imported/);
    } finally {
      await rmTestDir(tmpDir);
    }
  });

  it("reports info severity when no entry is unaccounted", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-reconcile-command-test-"));
    try {
      const globalDir = path.join(tmpDir, "global");
      const projectsRoot = path.join(tmpDir, "projects-memory");
      await fs.mkdir(globalDir, { recursive: true });
      await fs.mkdir(projectsRoot, { recursive: true });
      await fs.writeFile(path.join(globalDir, MEMORY_FILE), "live entry", "utf-8");

      const notifications: { message: string; level: string }[] = [];
      let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
      registerReconcileMemoryCommand(
        { registerCommand: (_name: string, options: { handler: typeof handler }) => { handler = options.handler; } } as never,
        makeConfig(globalDir, projectsRoot),
        globalDir,
      );
      await handler!("", { ui: { notify: (message: string, level: string) => notifications.push({ message, level }) } });

      assert.equal(notifications[0].level, "info");
      assert.match(notifications[0].message, /No unaccounted entries/);
    } finally {
      await rmTestDir(tmpDir);
    }
  });
});
