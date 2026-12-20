import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENTRY_DELIMITER } from "../src/constants.js";
import { migrateLegacyProjectMemoryDirs } from "../src/project-memory-migration.js";

describe("project memory migration reliability", () => {
  let tmpDir: string;
  let agentRoot: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "project-migration-reliability-"));
    agentRoot = path.join(tmpDir, "agent");
    fs.mkdirSync(agentRoot, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("keeps the destination unchanged on rename failure and retries once", () => {
    const legacyDir = path.join(agentRoot, "project-a");
    const targetDir = path.join(agentRoot, "projects-memory", "project-a");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "MEMORY.md"), ["shared", "legacy only"].join(ENTRY_DELIMITER), "utf-8");
    fs.writeFileSync(path.join(targetDir, "MEMORY.md"), ["shared", "new only"].join(ENTRY_DELIMITER), "utf-8");
    const original = fs.readFileSync(path.join(targetDir, "MEMORY.md"), "utf-8");

    const failed = migrateLegacyProjectMemoryDirs(agentRoot, undefined, {
      renameFile: () => {
        throw new Error("injected rename failure");
      },
    });

    assert.equal(fs.readFileSync(path.join(targetDir, "MEMORY.md"), "utf-8"), original);
    assert.equal(fs.readFileSync(path.join(legacyDir, "MEMORY.md"), "utf-8"), ["shared", "legacy only"].join(ENTRY_DELIMITER));
    assert.equal(failed.failures.length, 1);
    assert.equal(failed.failures[0].project, "project-a");
    assert.equal(failed.failures[0].retryable, true);
    assert.equal(typeof failed.failures[0].code, "string");
    assert.equal(
      fs.readdirSync(targetDir).some((name) => name.startsWith(".pi-hermes-migration-")),
      false,
    );

    const retried = migrateLegacyProjectMemoryDirs(agentRoot);
    assert.equal(retried.failures.length, 0);
    assert.deepStrictEqual(
      fs.readFileSync(path.join(targetDir, "MEMORY.md"), "utf-8").split(ENTRY_DELIMITER),
      ["shared", "new only", "legacy only"],
    );
    assert.equal(
      fs.readFileSync(path.join(targetDir, "MEMORY.md"), "utf-8").split(ENTRY_DELIMITER).length,
      3,
    );
  });

  it("removes dead-owner temporaries and preserves live-owner temporaries", () => {
    const legacyDir = path.join(agentRoot, "project-a");
    const targetDir = path.join(agentRoot, "projects-memory", "project-a");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "MEMORY.md"), "legacy", "utf-8");
    const dead = path.join(targetDir, ".pi-hermes-migration-999999-11111111-1111-4111-8111-111111111111.tmp");
    const live = path.join(targetDir, `.pi-hermes-migration-${process.pid}-22222222-2222-4222-8222-222222222222.tmp`);
    fs.writeFileSync(dead, "abandoned", "utf-8");
    fs.writeFileSync(live, "active", "utf-8");

    const result = migrateLegacyProjectMemoryDirs(agentRoot);

    assert.equal(result.failures.length, 0);
    assert.equal(fs.existsSync(dead), false);
    assert.equal(fs.existsSync(live), true);
    assert.equal(fs.readFileSync(path.join(targetDir, "MEMORY.md"), "utf-8"), "legacy");
  });

  it("continues with other projects when one project fails", () => {
    for (const name of ["project-a", "project-b"]) {
      const legacyDir = path.join(agentRoot, name);
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, "MEMORY.md"), `legacy ${name}`, "utf-8");
    }
    const failed = migrateLegacyProjectMemoryDirs(agentRoot, undefined, {
      renameFile: (temp, target) => {
        if (target.includes(`${path.sep}project-a${path.sep}`)) throw new Error("injected project-a failure");
        fs.renameSync(temp, target);
      },
    });

    assert.equal(failed.failures.length, 1);
    assert.equal(failed.failures[0].project, "project-a");
    assert.equal(fs.readFileSync(path.join(agentRoot, "projects-memory", "project-b", "MEMORY.md"), "utf-8"), "legacy project-b");
  });

  it("preserves the merged destination file mode", () => {
    const legacyDir = path.join(agentRoot, "project-a");
    const targetDir = path.join(agentRoot, "projects-memory", "project-a");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "MEMORY.md"), ["shared", "legacy only"].join(ENTRY_DELIMITER), "utf-8");
    const destination = path.join(targetDir, "MEMORY.md");
    fs.writeFileSync(destination, ["shared", "new only"].join(ENTRY_DELIMITER), "utf-8");
    fs.chmodSync(destination, 0o600);

    const result = migrateLegacyProjectMemoryDirs(agentRoot);

    assert.equal(result.failures.length, 0);
    assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
  });
});
