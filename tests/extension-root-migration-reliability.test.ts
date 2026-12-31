import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openSqliteDatabase } from "#sqlite";
import { isDatabaseMigrationPending as isMigrationPendingForTest, migrateExtensionRoot } from "../src/extension-root-migration.js";
import { rmTestDirSync } from "./helpers/cleanup.js";
import { migrateLegacyProjectMemoryDirs } from "../src/project-memory-migration.js";
import { syncMarkdownMemoriesToSqlite } from "../src/handlers/sync-markdown-memories.js";
import { DatabaseManager } from "../src/store/db.js";

let tmpDir = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "extension-migration-reliability-"));
});

afterEach(() => {
  rmTestDirSync(tmpDir);
});

function makeLegacyDirs() {
  return {
    legacy: path.join(tmpDir, "memory"),
    target: path.join(tmpDir, "pi-hermes-memory"),
  };
}

describe("extension root migration reliability", () => {
  it("limits opt-in migration and sync timings to phase names and durations", async (t) => {
    const previous = process.env.PI_TIMING;
    const lines: string[] = [];
    t.mock.method(console, "error", (line: string) => lines.push(line));
    t.after(() => {
      if (previous === undefined) delete process.env.PI_TIMING;
      else process.env.PI_TIMING = previous;
    });
    for (const enabled of [false, true]) {
      process.env.PI_TIMING = enabled ? "1" : "0";
      const root = path.join(tmpDir, String(enabled));
      const legacy = path.join(root, "memory");
      const target = path.join(root, "pi-hermes-memory");
      fs.mkdirSync(legacy, { recursive: true });
      fs.writeFileSync(path.join(legacy, "MEMORY.md"), "private note");
      const seed = new DatabaseManager(legacy);
      seed.setQuickCheckOnOpen(false);
      seed.getDb();
      seed.close();
      assert.deepEqual((await migrateExtensionRoot(legacy, target)).criticalFailures, []);
      migrateLegacyProjectMemoryDirs(root);
      const db = new DatabaseManager(target);
      db.setQuickCheckOnOpen(false);
      try {
        const result = await syncMarkdownMemoriesToSqlite(db, target, undefined, root);
        assert.equal(result.imported, 1);
      } finally {
        db.close();
      }
      if (!enabled) assert.deepEqual(lines, []);
    }
    for (const line of lines) assert.match(line, /^\[pi-hermes-memory timing\] [a-z.-]+: \d+ms$/);
    for (const label of ["migration.database", "migration.files", "project-migration.sweep", "sync.markdown"]) {
      assert.ok(lines.some(line => line.includes(`] ${label}: `)), label);
    }
  });

  it("does not open the database lock for a file-only legacy root", async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "MEMORY.md"), "legacy", "utf-8");

    const result = await migrateExtensionRoot(legacy, target);

    assert.deepStrictEqual(result.criticalFailures, []);
    assert.equal(fs.readFileSync(path.join(target, "MEMORY.md"), "utf-8"), "legacy");
    assert.equal(fs.existsSync(path.join(target, ".pi-hermes-locks.sqlite")), false);
  });

  it("classifies an injected publish failure as retryable", async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    const db = openSqliteDatabase(path.join(legacy, "sessions.db"));
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('legacy')");
    db.close();

    const result = await migrateExtensionRoot(legacy, target, {
      publishDatabaseFile: async () => {
        throw new Error("injected publish failure");
      },
    });

    assert.equal(result.criticalFailures.length, 1);
    assert.equal(result.criticalFailures[0].retryable, true);
    assert.equal(typeof result.criticalFailures[0].code, "string");
    assert.ok(result.criticalFailures[0].code.length > 0);
  });

  it("releases the migration lease when aborted during backup", async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    const db = openSqliteDatabase(path.join(legacy, "sessions.db"));
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('legacy')");
    db.close();

    const controller = new AbortController();
    const reason = new Error("abort migration");
    await assert.rejects(
      migrateExtensionRoot(legacy, target, {
        signal: controller.signal,
        backupDatabase: async () => {
          controller.abort(reason);
        },
      }),
      (error) => error === reason,
    );

    const retried = await migrateExtensionRoot(legacy, target);
    assert.deepStrictEqual(retried.criticalFailures, []);
    assert.equal(fs.existsSync(path.join(target, "sessions.db")), true);
  });

  it("recovers an interrupted retirement from the manifest marker", async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    const retirement = path.join(legacy, ".sessions-db-retirement-recovery");
    fs.mkdirSync(retirement);
    fs.writeFileSync(path.join(retirement, "sessions.db"), "interrupted raw database", "utf-8");
    fs.writeFileSync(path.join(retirement, "sessions.db-wal"), "interrupted raw wal", "utf-8");
    fs.writeFileSync(
      path.join(target, ".sessions-db-migration-pending"),
      JSON.stringify({
        version: 1,
        runId: "recovery-run",
        staging: ".sessions-db-migration-recovery",
        retirement: ".sessions-db-retirement-recovery",
        expected: ["sessions.db", "sessions.db-wal"],
        published: [],
      }),
      "utf-8",
    );

    const result = await migrateExtensionRoot(legacy, target);

    assert.deepStrictEqual(result.criticalFailures, []);
    assert.equal(fs.readFileSync(path.join(target, "sessions.db"), "utf-8"), "interrupted raw database");
    assert.equal(fs.readFileSync(path.join(target, "sessions.db-wal"), "utf-8"), "interrupted raw wal");
    assert.equal(fs.existsSync(path.join(target, ".sessions-db-migration-pending")), false);
    assert.equal(fs.existsSync(retirement), false);
  });

  it("removes only owned partial publication before restoring the raw generation", async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    const retirement = path.join(legacy, ".sessions-db-retirement-raw");
    fs.mkdirSync(retirement);
    fs.writeFileSync(path.join(retirement, "sessions.db"), "raw database", "utf-8");
    fs.writeFileSync(path.join(retirement, "sessions.db-wal"), "raw wal", "utf-8");
    fs.linkSync(path.join(retirement, "sessions.db"), path.join(target, "sessions.db"));
    const identity = fs.lstatSync(path.join(retirement, "sessions.db"));
    const walIdentity = fs.lstatSync(path.join(retirement, "sessions.db-wal"));
    fs.writeFileSync(
      path.join(target, ".sessions-db-migration-pending"),
      JSON.stringify({
        version: 1,
        runId: "partial-run",
        staging: ".sessions-db-migration-partial",
        retirement: ".sessions-db-retirement-raw",
        expected: ["sessions.db", "sessions.db-wal"],
        published: [
          { name: "sessions.db", dev: identity.dev, ino: identity.ino },
          { name: "sessions.db-wal", dev: walIdentity.dev, ino: walIdentity.ino },
        ],
      }),
      "utf-8",
    );

    const result = await migrateExtensionRoot(legacy, target);

    assert.deepStrictEqual(result.criticalFailures, []);
    assert.equal(fs.readFileSync(path.join(target, "sessions.db"), "utf-8"), "raw database");
    assert.equal(fs.readFileSync(path.join(target, "sessions.db-wal"), "utf-8"), "raw wal");
    assert.equal(fs.existsSync(retirement), false);
  });

  it("cleans dead-owner stale temporaries but preserves a live-owner temporary", async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(legacy, "MEMORY.md"), "legacy", "utf-8");
    const dead = path.join(target, ".pi-hermes-migration-999999-11111111-1111-4111-8111-111111111111.tmp");
    const live = path.join(target, `.pi-hermes-migration-${process.pid}-22222222-2222-4222-8222-222222222222.tmp`);
    fs.writeFileSync(dead, "abandoned", "utf-8");
    fs.writeFileSync(live, "active", "utf-8");

    const result = await migrateExtensionRoot(legacy, target);

    assert.deepStrictEqual(result.criticalFailures, []);
    assert.equal(fs.existsSync(dead), false);
    assert.equal(fs.existsSync(live), true);
    assert.equal(fs.existsSync(path.join(target, "MEMORY.md")), true);
  });

  it("falls back to rename on unsupported hard links and preserves the source on failure", async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(legacy, "one.md"), "one", "utf-8");

    const fallback = await migrateExtensionRoot(legacy, target, {
      copyFile: async (source, destination) => {
        fs.copyFileSync(source, destination);
      },
      linkFile: async () => {
        throw Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" });
      },
    });
    assert.deepStrictEqual(fallback.criticalFailures, []);
    assert.equal(fs.readFileSync(path.join(target, "one.md"), "utf-8"), "one");
    assert.equal(fs.existsSync(path.join(legacy, "one.md")), false);

    const secondLegacy = path.join(tmpDir, "memory2");
    const secondTarget = path.join(tmpDir, "target2");
    fs.mkdirSync(secondLegacy, { recursive: true });
    fs.mkdirSync(secondTarget, { recursive: true });
    fs.writeFileSync(path.join(secondLegacy, "two.md"), "two", "utf-8");
    const failed = await migrateExtensionRoot(secondLegacy, secondTarget, {
      copyFile: async (source, destination) => {
        fs.copyFileSync(source, destination);
      },
      linkFile: async () => {
        throw Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" });
      },
      renameFile: async () => {
        throw new Error("rename unavailable");
      },
    });
    assert.equal(fs.existsSync(path.join(secondLegacy, "two.md")), true);
    assert.equal(fs.existsSync(path.join(secondTarget, "two.md")), false);
    assert.ok(failed.warnings.some((warning) => warning.includes("rename unavailable")));
    assert.equal(
      fs.readdirSync(secondTarget).some((name) => name.startsWith(".pi-hermes-migration-")),
      false,
    );
  });

  it("preserves a completed publication when a legacy database is recreated", async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(legacy, "sessions.db"), "recreated legacy", "utf-8");
    const destination = path.join(target, "sessions.db");
    fs.writeFileSync(destination, "original destination", "utf-8");
    const identity = fs.lstatSync(destination);
    fs.writeFileSync(
      path.join(target, ".sessions-db-migration-pending"),
      JSON.stringify({
        version: 1,
        runId: "complete-run",
        staging: ".sessions-db-migration-complete",
        retirement: ".sessions-db-retirement-complete",
        expected: ["sessions.db"],
        published: [{ name: "sessions.db", dev: identity.dev, ino: identity.ino }],
      }),
      "utf-8",
    );

    const result = await migrateExtensionRoot(legacy, target);

    assert.equal(result.criticalFailures[0]?.code, "manual-recovery");
    assert.equal(result.criticalFailures[0]?.retryable, false);
    assert.equal(fs.readFileSync(destination, "utf-8"), "original destination");
    assert.equal(fs.existsSync(path.join(legacy, "sessions.db")), true);
    assert.equal(fs.existsSync(path.join(target, ".sessions-db-migration-pending")), true);
  });

  it("preflights legacy conflicts before restoring retired sidecars", async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(legacy, "sessions.db"), "recreated legacy", "utf-8");
    const retirement = path.join(legacy, ".sessions-db-retirement-conflict");
    fs.mkdirSync(retirement);
    fs.writeFileSync(path.join(retirement, "sessions.db"), "retired database", "utf-8");
    fs.writeFileSync(path.join(retirement, "sessions.db-wal"), "retired wal", "utf-8");
    fs.writeFileSync(
      path.join(target, ".sessions-db-migration-pending"),
      JSON.stringify({
        version: 1,
        runId: "conflict-run",
        staging: ".sessions-db-migration-conflict",
        retirement: ".sessions-db-retirement-conflict",
        expected: ["sessions.db", "sessions.db-wal"],
        published: [],
      }),
      "utf-8",
    );

    const result = await migrateExtensionRoot(legacy, target);

    assert.equal(result.criticalFailures[0]?.code, "manual-recovery");
    assert.equal(result.criticalFailures[0]?.retryable, false);
    assert.equal(fs.existsSync(path.join(legacy, "sessions.db-wal")), false);
    assert.equal(fs.existsSync(path.join(retirement, "sessions.db-wal")), true);
  });

  it("propagates header read errors instead of treating the database as corrupt", { skip: process.platform === "win32" }, async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    const source = path.join(legacy, "sessions.db");
    fs.writeFileSync(source, "SQLite format 3\u0000unreadable", "utf-8");
    fs.chmodSync(source, 0o000);
    try {
      const result = await migrateExtensionRoot(legacy, target);
      assert.equal(result.criticalFailures[0]?.code, "io-error");
      assert.equal(result.criticalFailures[0]?.retryable, true);
      assert.equal(fs.existsSync(path.join(target, "sessions.db")), false);
    } finally {
      if (fs.existsSync(source)) fs.chmodSync(source, 0o600);
    }
  });

  it("honors the rollback cleanup deadline without dangling work", async () => {
    const { legacy, target } = makeLegacyDirs();
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(legacy, "sessions.db"), "raw database", "utf-8");
    fs.writeFileSync(path.join(legacy, "sessions.db-shm"), "raw shm", "utf-8");
    let time = 0;
    const failed = await migrateExtensionRoot(legacy, target, {
      now: () => time,
      retireDatabaseFile: async (source, destination) => {
        await fs.promises.rename(source, destination);
        if (source.endsWith("sessions.db")) throw new Error("injected retirement failure");
      },
      restoreDatabaseFile: async (held, source) => {
        time = 5000;
        await fs.promises.link(held, source);
        await fs.promises.unlink(held);
      },
    });

    assert.equal(failed.criticalFailures[0]?.code, "rollback-incomplete");
    assert.equal(failed.criticalFailures[0]?.retryable, true);
    assert.equal(fs.existsSync(path.join(legacy, "sessions.db")), true);
    assert.equal(fs.existsSync(path.join(legacy, "sessions.db-shm")), false);
    assert.equal(isMigrationPendingForTest(legacy, target), true);

    const retried = await migrateExtensionRoot(legacy, target);
    assert.deepStrictEqual(retried.criticalFailures, []);
    assert.equal(fs.readFileSync(path.join(target, "sessions.db"), "utf-8"), "raw database");
    assert.equal(fs.readFileSync(path.join(target, "sessions.db-shm"), "utf-8"), "raw shm");
  });
});
