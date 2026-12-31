import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DatabaseManager } from "../../src/store/db.js";
import {
  migrateThenSyncMarkdownMemories,
  registerSyncMarkdownMemoriesCommand,
  syncMarkdownMemoriesToSqlite,
} from "../../src/handlers/sync-markdown-memories.js";
import { ENTRY_DELIMITER } from "../../src/constants.js";
import { AtomicLockCoordinator } from "../../src/store/atomic-lock-coordinator.js";
import { rmTestDirSync } from "../helpers/cleanup.js";

describe("markdown sync reliability", () => {
  let tmpDir: string;
  let agentRoot: string;
  let globalDir: string;
  let projectDir: string;
  let dbManager: DatabaseManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-markdown-reliability-"));
    agentRoot = path.join(tmpDir, "agent");
    globalDir = path.join(agentRoot, "memory");
    projectDir = path.join(agentRoot, "projects-memory", "project-a");
    fs.mkdirSync(globalDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(globalDir, "MEMORY.md"), "global entry", "utf-8");
    fs.writeFileSync(path.join(projectDir, "MEMORY.md"), "project entry", "utf-8");
    dbManager = new DatabaseManager(globalDir);
  });

  afterEach(() => {
    dbManager.close();
    rmTestDirSync(tmpDir);
  });

  function blockMemoryWrites(shouldFail: () => boolean) {
    const db = dbManager.getDb() as { prepare: (sql: string) => unknown };
    const original = db.prepare.bind(db);
    let writes = 0;
    db.prepare = (sql: string) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (/^INSERT(?: OR REPLACE)? INTO memories\b/i.test(normalized)) {
        writes++;
        if (shouldFail()) throw new Error("injected write failure");
      }
      return original(sql);
    };
    return {
      writes: () => writes,
      restore: () => {
        db.prepare = original;
      },
    };
  }

  it("retries a transient scope failure once and succeeds", async () => {
    let failures = 1;
    const blocker = blockMemoryWrites(() => failures-- > 0);
    try {
      const counters = await syncMarkdownMemoriesToSqlite(dbManager, globalDir, undefined, agentRoot);

      assert.equal(counters.failures.length, 0);
      assert.ok(counters.imported >= 1);
      assert.ok(blocker.writes() >= 2);
    } finally {
      blocker.restore();
    }
  });

  it("records a persistent scope failure after two attempts and repairs on a later sync", async () => {
    let remainingFailures = 2;
    const blocker = blockMemoryWrites(() => remainingFailures-- > 0);
    let first;
    try {
      first = await syncMarkdownMemoriesToSqlite(dbManager, globalDir, undefined, agentRoot, {
        onlyProjects: ["project-a"],
      });
      assert.equal(first.failures.length, 1);
      assert.equal(first.failures[0].code, "reconcile-error");
      assert.equal(first.failures[0].retryable, true);
      assert.equal(first.failures[0].attempts, 2);
      assert.equal(first.failures[0].project, null);
      assert.equal(first.failures[0].target, "memory");
      assert.match(first.warnings[0], /global\/memory: injected write failure/);
      assert.equal(blocker.writes(), 3);
      assert.ok(first.imported >= 1, "the project scope still imported");
      const fingerprint = dbManager.getDb().prepare(
        "SELECT value FROM extension_metadata WHERE key = ?",
      ).get('mdsync:v1:["global",null]');
      assert.equal(fingerprint, undefined);
    } finally {
      blocker.restore();
    }

    const second = await syncMarkdownMemoriesToSqlite(dbManager, globalDir, undefined, agentRoot, {
      onlyProjects: ["project-a"],
    });
    assert.equal(second.failures.length, 0);
    assert.ok(second.imported >= 1);
    const rows = dbManager.getDb().prepare(
      "SELECT COUNT(*) AS count FROM memories WHERE target = 'memory' AND project IS NULL",
    ).get() as { count: number };
    assert.equal(rows.count, 1);
  });

  it("isolates an unreadable scope and imports the readable project scope", async () => {
    fs.rmSync(path.join(globalDir, "MEMORY.md"));
    fs.mkdirSync(path.join(globalDir, "MEMORY.md"));

    const counters = await syncMarkdownMemoriesToSqlite(dbManager, globalDir, undefined, agentRoot, {
      onlyProjects: ["project-a"],
    });

    assert.equal(counters.failures.length, 1);
    assert.equal(counters.failures[0].code, "read-error");
    assert.equal(counters.failures[0].retryable, true);
    assert.equal(counters.failures[0].attempts, 2);
    const projectRows = dbManager.getDb().prepare(
      "SELECT content FROM memories WHERE project = 'project-a'",
    ).all() as Array<{ content: string }>;
    assert.deepStrictEqual(projectRows.map((row) => row.content), ["project entry"]);

    fs.rmSync(path.join(globalDir, "MEMORY.md"), { recursive: true });
    fs.writeFileSync(path.join(globalDir, "MEMORY.md"), "global entry", "utf-8");
    const retried = await syncMarkdownMemoriesToSqlite(dbManager, globalDir, undefined, agentRoot, {
      onlyProjects: ["project-a"],
    });
    assert.equal(retried.failures.length, 0);
  });

  it("reports a lock failure once without retrying the wait", async () => {
    const prototype = AtomicLockCoordinator.prototype as unknown as {
      tryAcquire: (...args: unknown[]) => unknown;
    };
    const original = prototype.tryAcquire;
    let calls = 0;
    prototype.tryAcquire = (...args: unknown[]) => {
      calls++;
      throw new Error("Memory mutation already in progress for locked-file");
    };
    try {
      const counters = await syncMarkdownMemoriesToSqlite(dbManager, globalDir, undefined, agentRoot, {
        onlyProjects: ["project-a"],
      });
      assert.equal(counters.failures.length, 4);
      for (const failure of counters.failures) {
        assert.equal(failure.code, "lock-error");
        assert.equal(failure.retryable, true);
        assert.equal(failure.attempts, 1);
      }
      assert.equal(calls, 4);
    } finally {
      prototype.tryAcquire = original;
    }
  });

  it("reports a partial sync failure from the command without rolling back successes", async () => {
    fs.rmSync(path.join(globalDir, "MEMORY.md"));
    fs.mkdirSync(path.join(globalDir, "MEMORY.md"));
    let handler: unknown;
    const mockPi = {
      registerCommand: (_name: string, options: { handler: unknown }) => {
        handler = options.handler;
      },
    } as unknown as ExtensionAPI;
    const notifications: Array<{ message: string; severity: string }> = [];
    const ctx = {
      ui: { notify: (message: string, severity: string) => notifications.push({ message, severity }) },
    };
    registerSyncMarkdownMemoriesCommand(mockPi, dbManager, globalDir, undefined, agentRoot);
    await (handler as (args: unknown, ctx: unknown) => Promise<void>)({}, ctx);

    assert.ok(notifications.some((notification) =>
      notification.severity === "error"
      && notification.message.includes("❌ Markdown sync failed:")
      && notification.message.includes("1 scope")
      && notification.message.includes("retry")));
    assert.equal(notifications.some((notification) => notification.message.includes("SQLite sync complete")), false);
    const projectRows = dbManager.getDb().prepare(
      "SELECT content FROM memories WHERE project = 'project-a'",
    ).all() as Array<{ content: string }>;
    assert.deepStrictEqual(projectRows.map((row) => row.content), ["project entry"]);
  });

  it("preserves the typed migration failure on startup and retries after the failure clears", async () => {
    dbManager.close();
    const legacyDir = path.join(agentRoot, "memory-legacy");
    const targetDir = path.join(agentRoot, "pi-hermes-memory");
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyDb = new DatabaseManager(legacyDir);
    legacyDb.getDb().prepare(`
      INSERT INTO sessions (id, project, cwd, started_at, ended_at, message_count)
      VALUES ('legacy-session', 'legacy-project', '/legacy', '2026-07-01', NULL, 1)
    `).run();
    legacyDb.close();
    const targetManager = new DatabaseManager(targetDir);
    let succeeded = false;
    let firstError: unknown;
    try {
      await assert.rejects(
        migrateThenSyncMarkdownMemories(
          targetManager,
          legacyDir,
          targetDir,
          undefined,
          agentRoot,
          {
            publishDatabaseFile: async () => {
              throw new Error("injected publish failure");
            },
            onMigrationSucceeded: () => {
              succeeded = true;
            },
          },
        ),
        (error: unknown) => {
          firstError = error;
          return true;
        },
      );
      assert.equal(succeeded, false);
      const typed = firstError as { message: string; retryable?: boolean; failure?: { retryable?: boolean } };
      assert.match(typed.message, /sessions\.db migration failed: /);
      assert.equal(typed.retryable, true);
      assert.equal(typed.failure?.retryable, true);
      assert.equal(fs.existsSync(path.join(targetDir, "sessions.db")), false);

      await migrateThenSyncMarkdownMemories(targetManager, legacyDir, targetDir, undefined, agentRoot);
      const sessions = targetManager.getDb().prepare("SELECT id FROM sessions").all() as Array<{ id: string }>;
      assert.deepStrictEqual(sessions.map((session) => session.id), ["legacy-session"]);
    } finally {
      targetManager.close();
    }
  });
  it("propagates startup sync failures for lazy initialization retry", async () => {
    fs.rmSync(path.join(globalDir, "MEMORY.md"));
    fs.mkdirSync(path.join(globalDir, "MEMORY.md"));

    let error: unknown;
    await assert.rejects(
      migrateThenSyncMarkdownMemories(dbManager, null, globalDir, undefined, agentRoot),
      (caught: unknown) => {
        error = caught;
        return true;
      },
    );
    const typed = error as { message?: string; retryable?: boolean; failures?: Array<{ code?: string }> };
    assert.match(typed.message ?? "", /Markdown sync failed/);
    assert.equal(typed.retryable, true);
    assert.equal(typed.failures?.[0]?.code, "read-error");

    fs.rmSync(path.join(globalDir, "MEMORY.md"), { recursive: true });
    fs.writeFileSync(path.join(globalDir, "MEMORY.md"), "global entry", "utf-8");
    const retried = await migrateThenSyncMarkdownMemories(dbManager, null, globalDir, undefined, agentRoot);
    assert.equal(retried.failures.length, 0);
  });
});
