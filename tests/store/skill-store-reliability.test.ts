/**
 * Reliability tests for SkillStore writes, concurrent mutations and legacy migration.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import * as assert from "node:assert/strict";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import { SkillStore, writeFileAtomically } from "../../src/store/skill-store.js";
import { AtomicLockCoordinator } from "../../src/store/atomic-lock-coordinator.js";
import { canonicalStoragePath } from "../../src/store/canonical-storage-path.js";
import { withMarkdownMutationLock } from "../../src/store/markdown-mutation-lock.js";
import type { SkillResult } from "../../src/types.js";
import { rmTestDir } from "../helpers/cleanup.js";

let ROOT_DIR = "";
let GLOBAL_SKILLS_DIR = "";
let PROJECT_SKILLS_DIR = "";
let LEGACY_SKILLS_DIR = "";
let PI_GLOBAL_SKILLS_DIR = "";
let MIGRATION_SENTINEL = "";

function makeStore(): SkillStore {
  return new SkillStore({
    globalSkillsDir: GLOBAL_SKILLS_DIR,
    piGlobalSkillsDir: PI_GLOBAL_SKILLS_DIR,
    projectSkillsDir: PROJECT_SKILLS_DIR,
    projectName: "demo-project",
    legacySkillsDir: LEGACY_SKILLS_DIR,
    migrationSentinelPath: MIGRATION_SENTINEL,
  });
}

async function cleanSlate(): Promise<void> {
  await rmTestDir(ROOT_DIR);
  await fs.mkdir(GLOBAL_SKILLS_DIR, { recursive: true });
  await fs.mkdir(PROJECT_SKILLS_DIR, { recursive: true });
  await fs.mkdir(LEGACY_SKILLS_DIR, { recursive: true });
  await fs.mkdir(PI_GLOBAL_SKILLS_DIR, { recursive: true });
}

function legacyMarkdown(name: string, body = "## Procedure\n1. Do the legacy thing"): string {
  return [
    "---",
    `name: ${name}`,
    `description: Legacy ${name}`,
    "---",
    body,
  ].join("\n");
}

async function allPathsUnder(root: string): Promise<string[]> {
  const paths: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      paths.push(full);
      if (entry.isDirectory()) await walk(full);
    }
  };
  await walk(root);
  return paths;
}

function assertNoLockFiles(paths: string[]): void {
  const offending = paths.filter((file) => file.includes(".pi-hermes-locks") || file.includes("skill-locks"));
  assert.deepStrictEqual(offending, [], `lock files found inside protected root: ${offending.join(", ")}`);
}

async function skillLockInfo(
  skillPath: string,
  lockBase = ROOT_DIR,
): Promise<{ lockId: string; lockTarget: string }> {
  const canonical = await canonicalStoragePath(path.resolve(skillPath));
  const lockId = createHash("sha256").update(canonical).digest("hex");
  return {
    lockId,
    lockTarget: path.join(path.resolve(lockBase), "skill-locks", `${lockId}.lock`),
  };
}

describe("SkillStore reliability", { concurrency: 1 }, () => {
  before(async () => {
    ROOT_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "pi-skill-reliability-"));
    GLOBAL_SKILLS_DIR = path.join(ROOT_DIR, "global-skills");
    PROJECT_SKILLS_DIR = path.join(ROOT_DIR, "project-skills");
    LEGACY_SKILLS_DIR = path.join(ROOT_DIR, "legacy-skills");
    PI_GLOBAL_SKILLS_DIR = path.join(ROOT_DIR, "pi-global-skills");
    MIGRATION_SENTINEL = path.join(ROOT_DIR, ".skill-migration");
  });

  after(async () => {
    await rmTestDir(ROOT_DIR);
  });

  beforeEach(async () => {
    await cleanSlate();
  });

  afterEach(async () => {
    await cleanSlate();
  });

  it("failed skill write leaves no temporary file", async () => {
    const target = path.join(ROOT_DIR, "atomic-failure", "SKILL.md");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "keep.txt"), "keep", "utf-8");

    await assert.rejects(writeFileAtomically(target, "new content"));

    assert.deepStrictEqual(await fs.readdir(path.dirname(target)), ["SKILL.md"]);
    assert.strictEqual(await fs.readFile(path.join(target, "keep.txt"), "utf-8"), "keep");
  });

  it("concurrent section patches are all kept", async () => {
    const store = makeStore();
    const created = await store.create(
      "Concurrent Patch",
      "Concurrent patch skill",
      "## Procedure\n1. Start",
    );
    assert.ok(created.success, created.error);

    const sections = ["Pitfalls", "Verification", "Notes", "Examples", "Limits"];
    const results = await Promise.all(sections.map((section, index) => store.patch(
      created.skillId!,
      section,
      index % 2 === 0 ? `- ${section} note` : `1. ${section} step`,
    )));
    for (const result of results) assert.ok(result.success, result.error);

    const doc = await store.loadSkill(created.skillId!);
    assert.ok(doc);
    for (const section of sections) {
      assert.ok(doc.body.includes(`## ${section}`), `missing section ${section}`);
    }
    assert.strictEqual(doc.version, 1 + sections.length);
  });

  it("concurrent description and body updates are both kept", async () => {
    const store = makeStore();
    const created = await store.create(
      "Concurrent Update",
      "Original description",
      "## Procedure\n1. Original body",
    );
    assert.ok(created.success, created.error);

    const [descriptionUpdate, bodyUpdate] = await Promise.all([
      store.edit(created.skillId!, "Updated description", ""),
      store.edit(created.skillId!, "", "## Procedure\n1. Updated body"),
    ]);
    assert.ok(descriptionUpdate.success, descriptionUpdate.error);
    assert.ok(bodyUpdate.success, bodyUpdate.error);

    const doc = await store.loadSkill(created.skillId!);
    assert.ok(doc);
    assert.strictEqual(doc.description, "Updated description");
    assert.ok(doc.body.includes("Updated body"), doc.body);
    assert.strictEqual(doc.version, 3);
  });

  it("concurrent deletes remove the skill once", async () => {
    const store = makeStore();
    const created = await store.create(
      "Concurrent Delete",
      "Delete once",
      "## Procedure\n1. Remove",
    );
    assert.ok(created.success, created.error);

    const settled = await Promise.allSettled([
      store.delete(created.skillId!),
      store.delete(created.skillId!),
    ]);
    for (const outcome of settled) {
      assert.strictEqual(outcome.status, "fulfilled", "delete must not reject on a lost race");
    }
    const values: SkillResult[] = [];
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") values.push(outcome.value);
    }
    const successes = values.filter((value) => value.success);
    const missing = values.filter((value) => !value.success && /not found/i.test(value.error ?? ""));
    assert.strictEqual(successes.length, 1);
    assert.strictEqual(missing.length, 1);

    await assert.rejects(fs.access(created.path!));
    await assert.rejects(fs.access(path.dirname(created.path!)));
  });

  it("concurrent creates produce one skill", async () => {
    const store = makeStore();
    const [first, second] = await Promise.all([
      store.create("Same Slug", "First create", "## Procedure\n1. First", "global"),
      store.create("Same Slug", "Second create", "## Procedure\n1. Second", "global"),
    ]);

    const successes = [first, second].filter((result) => result.success);
    const failures = [first, second].filter((result) => !result.success);
    assert.strictEqual(successes.length, 1, JSON.stringify({ first, second }));
    assert.strictEqual(failures.length, 1);
    assert.strictEqual(failures[0].conflictType, "duplicate");

    const doc = await store.loadSkill("global:same-slug");
    assert.ok(doc, "one complete skill must exist");
    assert.ok(doc.body.includes("1. First") || doc.body.includes("1. Second"), doc.body);
  });

  it("concurrent move and create have one winner", async () => {
    const store = makeStore();
    const globalSkill = await store.create(
      "Move Target",
      "Global move source",
      "## Procedure\n1. Global body",
      "global",
    );
    assert.ok(globalSkill.success, globalSkill.error);

    const [moveResult, createResult] = await Promise.all([
      store.move(globalSkill.skillId!, "project"),
      store.create("Move Target", "Project create", "## Procedure\n1. Created body", "project"),
    ]);

    assert.strictEqual(
      [moveResult, createResult].filter((result) => result.success).length,
      1,
      JSON.stringify({ moveResult, createResult }),
    );
    const projectPath = path.join(PROJECT_SKILLS_DIR, "move-target", "SKILL.md");
    const globalPath = path.join(GLOBAL_SKILLS_DIR, "move-target", "SKILL.md");
    if (moveResult.success) {
      assert.strictEqual(createResult.success, false);
      assert.strictEqual(createResult.conflictType, "duplicate");
      assert.ok((await fs.readFile(projectPath, "utf-8")).includes("1. Global body"));
      await assert.rejects(fs.access(globalPath));
    } else {
      assert.ok(createResult.success, createResult.error);
      assert.ok(["scope-conflict", "duplicate"].includes(moveResult.conflictType ?? ""), moveResult.conflictType);
      assert.ok((await fs.readFile(projectPath, "utf-8")).includes("1. Created body"));
      assert.ok((await fs.readFile(globalPath, "utf-8")).includes("1. Global body"));
    }
  });

  it("opposite scope moves do not deadlock", async () => {
    const store = makeStore();
    const globalSkill = await store.create("Shared Move", "Global copy", "## Procedure\n1. Global", "global");
    const projectSkill = await store.create("Shared Move", "Project copy", "## Procedure\n1. Project", "project");
    assert.ok(globalSkill.success && projectSkill.success);
    const beforeGlobal = await fs.readFile(globalSkill.path!, "utf-8");
    const beforeProject = await fs.readFile(projectSkill.path!, "utf-8");

    const results = await Promise.all([
      store.move(globalSkill.skillId!, "project"),
      store.move(projectSkill.skillId!, "global"),
    ]);

    for (const result of results) {
      assert.strictEqual(result.success, false, JSON.stringify(result));
      assert.strictEqual(result.conflictType, "scope-conflict");
    }
    assert.strictEqual(await fs.readFile(globalSkill.path!, "utf-8"), beforeGlobal);
    assert.strictEqual(await fs.readFile(projectSkill.path!, "utf-8"), beforeProject);
  });

  it("failed destination lock releases the source lock", async (t) => {
    const store = makeStore();
    const created = await store.create(
      "Locked Move",
      "Move source",
      "## Procedure\n1. Source",
      "global",
    );
    assert.ok(created.success, created.error);

    const originalTryAcquire = AtomicLockCoordinator.prototype.tryAcquire;
    let attempts = 0;
    t.mock.method(
      AtomicLockCoordinator.prototype,
      "tryAcquire",
      function (this: AtomicLockCoordinator, key: string, options: { staleMs: number }) {
        attempts++;
        if (attempts === 2) throw new Error("injected lock acquisition failure");
        return originalTryAcquire.call(this, key, options);
      },
    );

    const failed = await store.move(created.skillId!, "project");
    assert.strictEqual(failed.success, false);
    assert.match(failed.error ?? "", /injected lock acquisition failure/);
    await fs.access(created.path!);
    await assert.rejects(fs.access(path.join(PROJECT_SKILLS_DIR, "locked-move")));

    const retried = await store.move(created.skillId!, "project");
    assert.ok(retried.success, `retry must not wait on a leaked source lock: ${retried.error}`);
    await fs.access(retried.path!);
    await assert.rejects(fs.access(created.path!));
  });

  it("custom memory directory keeps lock files outside the repository", async () => {
    const worktree = path.join(ROOT_DIR, "custom-repo");
    const customMemoryDir = path.join(worktree, "memory");
    const repoDir = path.join(worktree, ".agents", "skills");
    const lockBaseDir = path.join(ROOT_DIR, "agent-root");
    await fs.mkdir(worktree, { recursive: true });
    const store = new SkillStore({
      globalSkillsDir: path.join(customMemoryDir, "skills"),
      piGlobalSkillsDir: PI_GLOBAL_SKILLS_DIR,
      projectSkillsDir: repoDir,
      projectName: "demo-project",
      legacySkillsDir: LEGACY_SKILLS_DIR,
      migrationSentinelPath: path.join(customMemoryDir, ".skills-migrated"),
      lockBaseDir,
    });
    store.setProjectContext("demo-project", repoDir, [], {
      createWriteRootOnStart: false,
      repoWriteRoot: { boundary: worktree, trusted: true },
    });

    const globalSkill = await store.create(
      "Custom Global",
      "Global in custom memory",
      "## Procedure\n1. Global",
      "global",
    );
    assert.ok(globalSkill.success, globalSkill.error);
    const projectSkill = await store.create(
      "Repo Project",
      "Project in repo",
      "## Procedure\n1. Project",
      "project",
    );
    assert.ok(projectSkill.success, projectSkill.error);
    const patched = await store.patch(projectSkill.skillId!, "Procedure", "1. Patched");
    assert.ok(patched.success, patched.error);
    const moved = await store.move(globalSkill.skillId!, "project");
    assert.ok(moved.success, moved.error);

    assertNoLockFiles(await allPathsUnder(worktree));
    await fs.access(path.join(lockBaseDir, ".pi-hermes-locks.sqlite"));
  });

  it("trust revocation during create wait refuses the create", async (t) => {
    const store = makeStore();
    const worktree = path.join(ROOT_DIR, "worktree");
    await fs.mkdir(worktree, { recursive: true });
    const repoDir = path.join(worktree, ".agents", "skills");
    const setTrust = (trusted: boolean) => store.setProjectContext(
      "demo-project",
      repoDir,
      [PROJECT_SKILLS_DIR],
      {
        createWriteRootOnStart: false,
        repoWriteRoot: { boundary: worktree, trusted },
      },
    );
    setTrust(true);

    const targetPath = path.join(repoDir, "revoked-create", "SKILL.md");
    const targetLock = await skillLockInfo(targetPath);
    const holderReady = Promise.withResolvers<void>();
    const holderRelease = Promise.withResolvers<void>();
    const holder = withMarkdownMutationLock(targetLock.lockTarget, async () => {
      holderReady.resolve();
      await holderRelease.promise;
    });
    await holderReady.promise;

    const waiting = Promise.withResolvers<void>();
    const originalTryAcquire = AtomicLockCoordinator.prototype.tryAcquire;
    t.mock.method(
      AtomicLockCoordinator.prototype,
      "tryAcquire",
      function (this: AtomicLockCoordinator, key: string, options: { staleMs: number }) {
        if (key.includes(`${targetLock.lockId}.lock`)) waiting.resolve();
        return originalTryAcquire.call(this, key, options);
      },
    );
    try {
      const pending = store.create(
        "Revoked Create",
        "Trust revoked while waiting",
        "## Procedure\n1. Write",
        "project",
      );
      await waiting.promise;
      setTrust(false);
      holderRelease.resolve();
      const result = await pending;
      assert.strictEqual(result.success, false);
      assert.match(result.error ?? "", /has not trusted this project/);
      await assert.rejects(fs.access(path.join(repoDir, "revoked-create")));
    } finally {
      holderRelease.resolve();
      await holder;
    }
  });

  it("trust revocation during existing-skill writes refuses every write", async (t) => {
    const store = makeStore();
    const worktree = path.join(ROOT_DIR, "worktree");
    await fs.mkdir(worktree, { recursive: true });
    const repoDir = path.join(worktree, ".agents", "skills");
    const setTrust = (trusted: boolean) => store.setProjectContext(
      "demo-project",
      repoDir,
      [PROJECT_SKILLS_DIR],
      {
        createWriteRootOnStart: false,
        repoWriteRoot: { boundary: worktree, trusted },
      },
    );

    let watchedLockId = "";
    let onWaiting: (() => void) | null = null;
    const originalTryAcquire = AtomicLockCoordinator.prototype.tryAcquire;
    t.mock.method(
      AtomicLockCoordinator.prototype,
      "tryAcquire",
      function (this: AtomicLockCoordinator, key: string, options: { staleMs: number }) {
        if (watchedLockId && key.includes(`${watchedLockId}.lock`)) onWaiting?.();
        return originalTryAcquire.call(this, key, options);
      },
    );

    const cases: Array<{ name: string; action: (skillId: string) => Promise<SkillResult> }> = [
      { name: "patch", action: (skillId) => store.patch(skillId, "Procedure", "1. Tampered") },
      { name: "update", action: (skillId) => store.edit(skillId, "Tampered", "## Procedure\n1. Tampered") },
      { name: "delete", action: (skillId) => store.delete(skillId) },
      { name: "move", action: (skillId) => store.move(skillId, "global") },
    ];

    for (let index = 0; index < cases.length; index++) {
      const testCase = cases[index];
      setTrust(true);
      const created = await store.create(
        `Revoked ${index}`,
        "Trust revoked while waiting",
        "## Procedure\n1. Keep",
        "project",
      );
      assert.ok(created.success, created.error);
      const before = await fs.readFile(created.path!, "utf-8");
      const lock = await skillLockInfo(created.path!);
      const holderReady = Promise.withResolvers<void>();
      const holderRelease = Promise.withResolvers<void>();
      const holder = withMarkdownMutationLock(lock.lockTarget, async () => {
        holderReady.resolve();
        await holderRelease.promise;
      });
      await holderReady.promise;

      const waiting = Promise.withResolvers<void>();
      watchedLockId = lock.lockId;
      onWaiting = () => waiting.resolve();
      try {
        const pending = testCase.action(created.skillId!);
        await waiting.promise;
        onWaiting = null;
        setTrust(false);
        holderRelease.resolve();
        const result = await pending;
        assert.strictEqual(result.success, false, `${testCase.name}: ${JSON.stringify(result)}`);
        assert.match(result.error ?? "", /has not trusted this project/);
        assert.strictEqual(await fs.readFile(created.path!, "utf-8"), before);
      } finally {
        watchedLockId = "";
        onWaiting = null;
        holderRelease.resolve();
        await holder;
      }
    }
  });

  it("project switch during move wait does not write to the new project root", async (t) => {
    const projectA = path.join(ROOT_DIR, "project-a");
    const projectB = path.join(ROOT_DIR, "project-b");
    await fs.mkdir(projectA, { recursive: true });
    await fs.mkdir(projectB, { recursive: true });
    const store = makeStore();
    store.setProjectContext("project-a", projectA, [], {});
    const globalSkill = await store.create(
      "Switch Move",
      "Project switch during wait",
      "## Procedure\n1. Global",
      "global",
    );
    assert.ok(globalSkill.success, globalSkill.error);

    const targetLock = await skillLockInfo(path.join(projectA, "switch-move", "SKILL.md"));
    const holderReady = Promise.withResolvers<void>();
    const holderRelease = Promise.withResolvers<void>();
    const holder = withMarkdownMutationLock(targetLock.lockTarget, async () => {
      holderReady.resolve();
      await holderRelease.promise;
    });
    await holderReady.promise;

    const waiting = Promise.withResolvers<void>();
    const originalTryAcquire = AtomicLockCoordinator.prototype.tryAcquire;
    t.mock.method(
      AtomicLockCoordinator.prototype,
      "tryAcquire",
      function (this: AtomicLockCoordinator, key: string, options: { staleMs: number }) {
        if (key.includes(`${targetLock.lockId}.lock`)) waiting.resolve();
        return originalTryAcquire.call(this, key, options);
      },
    );
    try {
      const pending = store.move(globalSkill.skillId!, "project");
      await waiting.promise;
      store.setProjectContext("project-b", projectB, [], {});
      holderRelease.resolve();
      const result = await pending;
      assert.strictEqual(result.success, false);
      assert.match(result.error ?? "", /active project changed/);
      await fs.access(globalSkill.path!);
      await assert.rejects(fs.access(path.join(projectA, "switch-move")));
      await assert.rejects(fs.access(path.join(projectB, "switch-move")));
    } finally {
      holderRelease.resolve();
      await holder;
    }
  });

  it("repository skill mutations leave no lock files in the worktree", async () => {
    const store = makeStore();
    const worktree = path.join(ROOT_DIR, "worktree");
    await fs.mkdir(worktree, { recursive: true });
    const repoDir = path.join(worktree, ".agents", "skills");
    store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], {
      createWriteRootOnStart: false,
      repoWriteRoot: { boundary: worktree, trusted: true },
    });

    const created = await store.create(
      "Repo Skill",
      "Repository workflow",
      "## Procedure\n1. Initial",
      "project",
    );
    assert.ok(created.success, created.error);
    const patched = await store.patch(created.skillId!, "Procedure", "1. Updated");
    assert.ok(patched.success, patched.error);

    const paths = await allPathsUnder(worktree);
    assertNoLockFiles(paths);
    assert.ok(await fs.stat(path.join(repoDir, "repo-skill", "SKILL.md")));
  });

  it("untrusted repository mutations refuse before locking", async (t) => {
    const store = makeStore();
    const worktree = path.join(ROOT_DIR, "worktree");
    await fs.mkdir(worktree, { recursive: true });
    const repoDir = path.join(worktree, ".agents", "skills");
    store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], {
      createWriteRootOnStart: false,
      repoWriteRoot: { boundary: worktree, trusted: true },
    });
    const created = await store.create(
      "Hidden Skill",
      "Repository workflow",
      "## Procedure\n1. Initial",
      "project",
    );
    assert.ok(created.success, created.error);
    const skillFile = path.join(repoDir, "hidden-skill", "SKILL.md");
    const before = await fs.readFile(skillFile, "utf-8");

    store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], {
      createWriteRootOnStart: false,
      repoWriteRoot: { boundary: worktree, trusted: false },
    });
    const tryAcquire = t.mock.method(AtomicLockCoordinator.prototype, "tryAcquire");

    const results = [
      await store.patch(created.skillId!, "Procedure", "1. Tampered"),
      await store.edit(created.skillId!, "Tampered", "## Procedure\n1. Tampered"),
      await store.delete(created.skillId!),
      await store.move(created.skillId!, "global"),
    ];
    for (const result of results) {
      assert.strictEqual(result.success, false, JSON.stringify(result));
      assert.match(result.error ?? "", /has not trusted this project/);
    }
    assert.strictEqual(tryAcquire.mock.callCount(), 0, "refused mutations must not acquire a lock");
    assert.strictEqual(await fs.readFile(skillFile, "utf-8"), before);
    assertNoLockFiles(await allPathsUnder(worktree));
  });

  it("concurrent migration runs migrate once", async () => {
    await fs.writeFile(
      path.join(LEGACY_SKILLS_DIR, "legacy-skill.md"),
      legacyMarkdown("Legacy Skill"),
      "utf-8",
    );
    const storeA = makeStore();
    const storeB = makeStore();

    const [first, second] = await Promise.all([
      storeA.migrateLegacySkills(),
      storeB.migrateLegacySkills(),
    ]);

    assert.deepStrictEqual([...first.warnings, ...second.warnings], []);
    assert.strictEqual(first.migrated + second.migrated, 1);
    const migratedPath = path.join(GLOBAL_SKILLS_DIR, "legacy-skill", "SKILL.md");
    assert.ok((await fs.readFile(migratedPath, "utf-8")).includes("Do the legacy thing"));
    await fs.access(MIGRATION_SENTINEL);
  });

  it("thrown migration failure retries without a sentinel", async () => {
    // A regular file at the legacy directory path makes directory listing throw.
    await fs.rm(LEGACY_SKILLS_DIR, { recursive: true, force: true });
    await fs.writeFile(LEGACY_SKILLS_DIR, "not a directory", "utf-8");
    const store = makeStore();

    const first = await store.migrateLegacySkills();
    assert.ok(first.warnings.length >= 1, "thrown failure must be reported as a warning");
    await assert.rejects(fs.access(MIGRATION_SENTINEL), "a thrown run must not record the sentinel");

    await fs.rm(LEGACY_SKILLS_DIR, { recursive: true, force: true });
    await fs.mkdir(LEGACY_SKILLS_DIR, { recursive: true });
    await fs.writeFile(
      path.join(LEGACY_SKILLS_DIR, "legacy-retry.md"),
      legacyMarkdown("Legacy Retry", "## Procedure\n1. Retry works"),
      "utf-8",
    );
    const second = await store.migrateLegacySkills();
    assert.deepStrictEqual(second.warnings, []);
    assert.strictEqual(second.migrated, 1);
    await fs.access(MIGRATION_SENTINEL);
    assert.ok(
      (await fs.readFile(path.join(GLOBAL_SKILLS_DIR, "legacy-retry", "SKILL.md"), "utf-8"))
        .includes("Retry works"),
    );
  });

  it("retry skips already migrated legacy files", async () => {
    await fs.mkdir(path.join(LEGACY_SKILLS_DIR, "broken.md"), { recursive: true });
    await fs.writeFile(
      path.join(LEGACY_SKILLS_DIR, "legacy-skill.md"),
      legacyMarkdown("Legacy Skill"),
      "utf-8",
    );
    const store = makeStore();

    const first = await store.migrateLegacySkills();
    assert.strictEqual(first.migrated, 1);
    assert.ok(first.warnings.length >= 1);
    const migratedPath = path.join(GLOBAL_SKILLS_DIR, "legacy-skill", "SKILL.md");
    const before = await fs.readFile(migratedPath, "utf-8");

    const retry = await store.migrateLegacySkills();
    assert.strictEqual(retry.migrated, 0);
    assert.strictEqual(retry.skipped, 1);
    assert.strictEqual(await fs.readFile(migratedPath, "utf-8"), before);
    await assert.rejects(fs.access(MIGRATION_SENTINEL));
  });

  it("flat migration warnings do not suppress the sentinel", async () => {
    await fs.mkdir(path.join(GLOBAL_SKILLS_DIR, "flat-broken.md"), { recursive: true });
    await fs.writeFile(
      path.join(LEGACY_SKILLS_DIR, "legacy-good.md"),
      legacyMarkdown("Legacy Good"),
      "utf-8",
    );
    const store = makeStore();

    const first = await store.migrateLegacySkills();
    assert.strictEqual(first.migrated, 1);
    assert.ok(first.warnings.some((warning) => warning.startsWith("flat-broken.md:")));
    await fs.access(MIGRATION_SENTINEL);

    const second = await store.migrateLegacySkills();
    assert.strictEqual(second.migrated, 0);
    assert.ok(second.warnings.some((warning) => warning.startsWith("flat-broken.md:")));
  });

  it("flat migration rereads under source and destination locks after a concurrent patch", async (t) => {
    // Pick a flat name whose destination lock sorts before the source lock so
    // holding the destination blocks migration before it claims the source.
    let flatName = "";
    let heldTarget: { lockId: string; lockTarget: string } | null = null;
    for (let index = 0; index < 64; index++) {
      const name = `flat-race-${index}`;
      const sourceLock = await skillLockInfo(path.join(GLOBAL_SKILLS_DIR, `${name}.md`));
      const targetLock = await skillLockInfo(path.join(GLOBAL_SKILLS_DIR, name, "SKILL.md"));
      if (targetLock.lockId < sourceLock.lockId) {
        flatName = name;
        heldTarget = targetLock;
        break;
      }
    }
    assert.ok(heldTarget, "expected a flat slug whose destination lock sorts first");
    const targetLock = heldTarget;

    const flatPath = path.join(GLOBAL_SKILLS_DIR, `${flatName}.md`);
    await fs.writeFile(flatPath, legacyMarkdown(flatName, "## Procedure\n1. Before patch"), "utf-8");
    const holderReady = Promise.withResolvers<void>();
    const holderRelease = Promise.withResolvers<void>();
    const holder = withMarkdownMutationLock(targetLock.lockTarget, async () => {
      holderReady.resolve();
      await holderRelease.promise;
    });
    await holderReady.promise;

    const waiting = Promise.withResolvers<void>();
    const originalTryAcquire = AtomicLockCoordinator.prototype.tryAcquire;
    t.mock.method(
      AtomicLockCoordinator.prototype,
      "tryAcquire",
      function (this: AtomicLockCoordinator, key: string, options: { staleMs: number }) {
        if (key.includes(`${targetLock.lockId}.lock`)) waiting.resolve();
        return originalTryAcquire.call(this, key, options);
      },
    );

    const store = makeStore();
    let migration: Promise<unknown> | undefined;
    try {
      migration = store.migrateLegacySkills();
      await waiting.promise;
      const patched = await store.patch(
        `global:${flatName}`,
        "Procedure",
        "1. Patched during migration",
      );
      assert.ok(patched.success, patched.error);
      holderRelease.resolve();
      await holder;
      const result = await migration as { migrated: number; warnings: string[] };
      assert.deepStrictEqual(result.warnings, []);
      assert.strictEqual(result.migrated, 1);
      const migrated = await fs.readFile(path.join(GLOBAL_SKILLS_DIR, flatName, "SKILL.md"), "utf-8");
      assert.ok(migrated.includes("1. Patched during migration"), migrated);
      await assert.rejects(fs.access(flatPath));
    } finally {
      holderRelease.resolve();
      await holder;
      if (migration) await migration.catch(() => {});
    }
  });

  it("steady state skips the migration lock", async (t) => {
    const store = makeStore();
    await store.migrateLegacySkills();
    await fs.access(MIGRATION_SENTINEL);

    const tryAcquire = t.mock.method(AtomicLockCoordinator.prototype, "tryAcquire");
    const again = await store.migrateLegacySkills();

    assert.strictEqual(tryAcquire.mock.callCount(), 0);
    assert.strictEqual(again.migrated, 0);
    assert.strictEqual(again.warnings.length, 0);
  });

  it("empty install records the sentinel without a lock", async (t) => {
    await fs.rm(LEGACY_SKILLS_DIR, { recursive: true, force: true });
    const tryAcquire = t.mock.method(AtomicLockCoordinator.prototype, "tryAcquire");

    const result = await makeStore().migrateLegacySkills();

    assert.deepStrictEqual(result.warnings, []);
    assert.strictEqual(tryAcquire.mock.callCount(), 0);
    await fs.access(MIGRATION_SENTINEL);
  });

  it("migration timing omits skill content", async () => {
    await fs.writeFile(
      path.join(LEGACY_SKILLS_DIR, "timed-legacy.md"),
      legacyMarkdown("timed-legacy", "## Procedure\n1. TIMING_BODY_SENTINEL"),
      "utf-8",
    );
    const previous = process.env.PI_TIMING;
    process.env.PI_TIMING = "1";
    const lines: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      const result = await makeStore().migrateLegacySkills();
      assert.strictEqual(result.migrated, 1);
    } finally {
      console.error = originalError;
      if (previous === undefined) delete process.env.PI_TIMING;
      else process.env.PI_TIMING = previous;
    }

    const timingLines = lines.filter((line) => line.includes("[pi-hermes-memory timing] skills.migrate-legacy:"));
    assert.strictEqual(timingLines.length, 1, lines.join("\n"));
    assert.match(timingLines[0], /\d+ms/);
    for (const line of lines) {
      assert.ok(!line.includes("timed-legacy"), line);
      assert.ok(!line.includes("Legacy timed-legacy"), line);
      assert.ok(!line.includes("TIMING_BODY_SENTINEL"), line);
    }
  });
});
