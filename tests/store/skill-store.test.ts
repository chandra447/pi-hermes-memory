/**
 * Unit tests for SkillStore — scoped CRUD, migration, and Pi-native file layout.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import * as assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import { SkillStore } from "../../src/store/skill-store.js";
import { rmTestDir } from "../helpers/cleanup.js";

let ROOT_DIR = "";
let GLOBAL_SKILLS_DIR = "";
let PROJECT_SKILLS_DIR = "";
let LEGACY_SKILLS_DIR = "";
let PI_GLOBAL_SKILLS_DIR = "";
let MIGRATION_SENTINEL = "";

async function makeStore(withProject = true): Promise<SkillStore> {
  return new SkillStore({
    globalSkillsDir: GLOBAL_SKILLS_DIR,
    piGlobalSkillsDir: PI_GLOBAL_SKILLS_DIR,
    projectSkillsDir: withProject ? PROJECT_SKILLS_DIR : null,
    projectName: withProject ? "demo-project" : null,
    legacySkillsDir: LEGACY_SKILLS_DIR,
    migrationSentinelPath: MIGRATION_SENTINEL,
  });
}

async function cleanSlate(): Promise<void> {
  try {
    await rmTestDir(ROOT_DIR);
  } catch {
    // ignore
  }
  await fs.mkdir(GLOBAL_SKILLS_DIR, { recursive: true });
  await fs.mkdir(PROJECT_SKILLS_DIR, { recursive: true });
  await fs.mkdir(LEGACY_SKILLS_DIR, { recursive: true });
  await fs.mkdir(PI_GLOBAL_SKILLS_DIR, { recursive: true });
}

async function readFile(filePath: string): Promise<string> {
  return fs.readFile(filePath, "utf-8");
}

describe("SkillStore", { concurrency: 1 }, () => {
  before(async () => {
    ROOT_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "pi-skill-test-"));
    GLOBAL_SKILLS_DIR = path.join(ROOT_DIR, "global-skills");
    PROJECT_SKILLS_DIR = path.join(ROOT_DIR, "project-skills");
    LEGACY_SKILLS_DIR = path.join(ROOT_DIR, "legacy-skills");
    PI_GLOBAL_SKILLS_DIR = path.join(ROOT_DIR, "pi-global-skills");
    MIGRATION_SENTINEL = path.join(ROOT_DIR, ".skill-migration");
  });

  after(async () => {
    try {
      await rmTestDir(ROOT_DIR);
    } catch {
      // ignore
    }
  });

  beforeEach(async () => {
    await cleanSlate();
  });

  afterEach(async () => {
    await cleanSlate();
  });

  describe("create()", () => {
    it("writes global skills to <slug>/SKILL.md", async () => {
      const store = await makeStore();
      const result = await store.create(
        "Debug TypeScript Errors",
        "Step-by-step approach to debugging TS errors",
        "## Procedure\n1. Read the error\n2. Check types",
      );

      assert.ok(result.success, `create failed: ${result.error}`);
      assert.strictEqual(result.skillId, "global:debug-typescript-errors");
      const filePath = path.join(GLOBAL_SKILLS_DIR, "debug-typescript-errors", "SKILL.md");
      const raw = await readFile(filePath);
      assert.ok(raw.includes('name: "debug-typescript-errors"'));
      assert.ok(raw.includes('display_name: "Debug TypeScript Errors"'));
      assert.ok(raw.includes('description: "Step-by-step approach to debugging TS errors"'));
      assert.ok(raw.includes("version: 1"));
      assert.ok(raw.includes("## Procedure"));
    });

    it("writes explicit project skills to projects-memory/<project>/skills/<slug>/SKILL.md", async () => {
      const store = await makeStore();
      const result = await store.create(
        "Release App",
        "Release this repository",
        "## Procedure\n1. Run pnpm build\n2. Run pnpm deploy",
        "project",
      );

      assert.ok(result.success, `create failed: ${result.error}`);
      assert.strictEqual(result.skillId, "project:demo-project:release-app");
      const filePath = path.join(PROJECT_SKILLS_DIR, "release-app", "SKILL.md");
      const raw = await readFile(filePath);
      assert.ok(raw.includes('name: "release-app"'));
      assert.ok(raw.includes('display_name: "Release App"'));
      assert.ok(raw.includes("Run pnpm deploy"));
    });

    it("classifies transferable procedures as global by default", async () => {
      const store = await makeStore();
      const result = await store.create(
        "debug-fetch-errors",
        "Reusable workflow for tracing fetch failures",
        "## Procedure\n1. Reproduce the request\n2. Check the network trace\n3. Compare status codes",
      );

      assert.ok(result.success, `create failed: ${result.error}`);
      assert.strictEqual(result.scope, "global");
      assert.strictEqual(result.skillId, "global:debug-fetch-errors");
    });

    it("classifies repo-specific procedures as project by default", async () => {
      const store = await makeStore();
      const result = await store.create(
        "release-demo-project",
        "How to release this repo",
        "## Procedure\n1. In this repo, run pnpm build\n2. Check package.json scripts\n3. Deploy from src/server",
      );

      assert.ok(result.success, `create failed: ${result.error}`);
      assert.strictEqual(result.scope, "project");
      assert.strictEqual(result.skillId, "project:demo-project:release-demo-project");
    });

    it("returns error for empty name", async () => {
      const store = await makeStore();
      const result = await store.create("", "desc", "body");
      assert.ok(!result.success);
      assert.ok(result.error!.includes("name is required"));
    });

    it("returns error for duplicate slug in same scope", async () => {
      const store = await makeStore();
      await store.create("my-skill", "desc", "body");

      const result = await store.create("my skill", "new desc", "new body");
      assert.ok(!result.success);
      assert.ok(result.error!.includes("already exists"));
      assert.strictEqual(result.conflictType, "duplicate");
      assert.deepStrictEqual(result.similarSkillIds, ["global:my-skill"]);
      assert.strictEqual(result.suggestedAction, "patch");
    });

    it("blocks creating a similar global skill and suggests patching", async () => {
      const store = await makeStore();
      await store.create(
        "debug-typescript-errors",
        "Step-by-step workflow for debugging TypeScript compiler errors, type mismatches, and incorrect type assumptions",
        "## Procedure\n1. Reproduce\n2. Inspect inferred types",
      );

      const result = await store.create(
        "debug-typescript-errors-fast",
        "Step-by-step workflow for debugging TypeScript compiler errors, type mismatches, and incorrect type assumptions",
        "## Procedure\n1. Reproduce\n2. Narrow the failing type",
      );

      assert.ok(!result.success);
      assert.strictEqual(result.conflictType, "similar");
      assert.strictEqual(result.suggestedAction, "patch");
      assert.ok(result.similarSkillIds?.includes("global:debug-typescript-errors"));
      assert.ok(result.error?.includes("similar global skill already exists"));

      const index = await store.loadIndex("global");
      assert.strictEqual(index.length, 1);
    });

    it("blocks near-name global collisions even when descriptions diverge", async () => {
      const store = await makeStore();
      await store.create(
        "debug-typescript-errors",
        "Step-by-step workflow for debugging TypeScript compiler errors",
        "## Procedure\n1. Reproduce\n2. Inspect types",
      );

      const result = await store.create(
        "debug-typescript-errors-runtime",
        "Incident-response runbook for on-call paging, service alerts, and runtime triage escalation",
        "## Procedure\n1. Acknowledge page\n2. Escalate and contain",
      );

      assert.ok(!result.success);
      assert.strictEqual(result.conflictType, "name-collision");
      assert.strictEqual(result.suggestedAction, "rename");
      assert.ok(result.similarSkillIds?.includes("global:debug-typescript-errors"));
      assert.ok(result.error?.includes("near-name global skill already exists"));

      const index = await store.loadIndex("global");
      assert.strictEqual(index.length, 1);
    });

    it("allows creating distinct global skills", async () => {
      const store = await makeStore();
      await store.create(
        "debug-typescript-errors",
        "Step-by-step workflow for debugging TypeScript compiler errors",
        "## Procedure\n1. Reproduce\n2. Inspect types",
      );

      const result = await store.create(
        "optimize-postgres-indexes",
        "How to profile slow PostgreSQL queries and add safe indexes",
        "## Procedure\n1. Capture EXPLAIN ANALYZE\n2. Evaluate index options",
      );

      assert.ok(result.success, `create failed unexpectedly: ${result.error}`);
      assert.strictEqual(result.skillId, "global:optimize-postgres-indexes");

      const index = await store.loadIndex("global");
      assert.strictEqual(index.length, 2);
    });

    it("does not allow project scope without an active project", async () => {
      const store = await makeStore(false);
      const result = await store.create("repo-only", "desc", "body", "project");
      assert.ok(!result.success);
      assert.ok(result.error!.includes("active project"));
    });
  });

  describe("loadIndex()", () => {
    it("returns both global and project skills", async () => {
      const store = await makeStore();
      await store.create("skill-a", "First skill", "body a");
      await store.create("skill-b", "Second skill", "body b", "project");

      const index = await store.loadIndex();
      assert.strictEqual(index.length, 2);
      assert.ok(index.some((skill) => skill.skillId === "global:skill-a"));
      assert.ok(index.some((skill) => skill.skillId === "project:demo-project:skill-b"));
    });

    it("includes existing user-managed global Pi skills", async () => {
      const store = await makeStore();
      const customDir = path.join(GLOBAL_SKILLS_DIR, "manual-skill");
      await fs.mkdir(customDir, { recursive: true });
      await fs.writeFile(path.join(customDir, "SKILL.md"), [
        "---",
        "name: manual-skill",
        "description: A manually created Pi skill",
        "---",
        "# Manual Skill",
      ].join("\n"), "utf-8");

      const index = await store.loadIndex();
      assert.strictEqual(index.length, 1);
      assert.strictEqual(index[0].skillId, "global:manual-skill");
      assert.strictEqual(index[0].scope, "global");
    });

    it("returns empty array when no skills exist", async () => {
      const store = await makeStore();
      const index = await store.loadIndex();
      assert.deepStrictEqual(index, []);
    });

    it("sorts skills by updated date descending, then created date descending", async () => {
      const store = await makeStore();
      const olderDir = path.join(GLOBAL_SKILLS_DIR, "older-skill");
      const newerDir = path.join(GLOBAL_SKILLS_DIR, "newer-skill");
      await fs.mkdir(olderDir, { recursive: true });
      await fs.mkdir(newerDir, { recursive: true });
      await fs.writeFile(path.join(olderDir, "SKILL.md"), [
        "---",
        'name: "older-skill"',
        'description: "Older skill"',
        "version: 2",
        'created: "2026-05-18"',
        'updated: "2026-05-20"',
        "---",
        "## Procedure",
        "1. Old",
      ].join("\n"), "utf-8");
      await fs.writeFile(path.join(newerDir, "SKILL.md"), [
        "---",
        'name: "newer-skill"',
        'description: "Newer skill"',
        "version: 1",
        'created: "2026-05-19"',
        'updated: "2026-05-21"',
        "---",
        "## Procedure",
        "1. New",
      ].join("\n"), "utf-8");

      const index = await store.loadIndex("global");
      assert.strictEqual(index[0]?.skillId, "global:newer-skill");
      assert.strictEqual(index[1]?.skillId, "global:older-skill");
      assert.ok(index[0]!.updated >= index[1]!.updated);
    });
  });

  describe("loadSkill()", () => {
    it("returns full document with scope and skill id", async () => {
      const store = await makeStore();
      const created = await store.create("My Skill", "A test skill", "## Procedure\n1. Do it");

      const doc = await store.loadSkill(created.skillId!);

      assert.ok(doc);
      assert.strictEqual(doc!.skillId, "global:my-skill");
      assert.strictEqual(doc!.scope, "global");
      assert.strictEqual(doc!.name, "my-skill");
      assert.strictEqual(doc!.displayName, "My Skill");
      assert.strictEqual(doc!.description, "A test skill");
      assert.strictEqual(doc!.version, 1);
      assert.ok(doc!.body.includes("## Procedure"));
    });

    it("returns null for missing skill id", async () => {
      const store = await makeStore();
      const doc = await store.loadSkill("global:missing");
      assert.strictEqual(doc, null);
    });
  });

  describe("patch()", () => {
    it("replaces an existing section by skill id", async () => {
      const store = await makeStore();
      const created = await store.create("test", "desc", "## Procedure\n1. Old way\n\n## Pitfalls\nWatch out");

      const result = await store.patch(created.skillId!, "Procedure", "1. New way\n2. Better way");
      assert.ok(result.success, `patch failed: ${result.error}`);

      const doc = await store.loadSkill(created.skillId!);
      assert.ok(doc!.body.includes("1. New way"));
      assert.ok(!doc!.body.includes("1. Old way"));
      assert.ok(doc!.body.includes("## Pitfalls"));
    });

    it("appends a missing section", async () => {
      const store = await makeStore();
      const created = await store.create("test", "desc", "## Procedure\n1. Do it");

      const result = await store.patch(created.skillId!, "Verification", "Run the tests");
      assert.ok(result.success, `patch failed: ${result.error}`);

      const doc = await store.loadSkill(created.skillId!);
      assert.ok(doc!.body.includes("## Verification"));
      assert.ok(doc!.body.includes("Run the tests"));
      assert.strictEqual(doc!.version, 2);
    });

    it("coerces JSON string arrays into ordered Procedure steps", async () => {
      const store = await makeStore();
      const created = await store.create("test", "desc", "## Procedure\n1. Old\n\n## Pitfalls\n- Keep me");

      const result = await store.patch(
        created.skillId!,
        "Procedure",
        JSON.stringify(["First step", "Second step"]),
      );
      assert.ok(result.success, `patch failed: ${result.error}`);

      const doc = await store.loadSkill(created.skillId!);
      assert.match(doc!.body, /## Procedure\n1\. First step\n2\. Second step/);
      assert.match(doc!.body, /## Pitfalls\n- Keep me/);
      assert.doesNotMatch(doc!.body, /\[\"First step\"/);
    });

    it("rejects JSON object patch payloads", async () => {
      const store = await makeStore();
      const created = await store.create("test", "desc", "## Procedure\n1. Keep");

      const result = await store.patch(created.skillId!, "Procedure", '{"steps":["a"]}');
      assert.equal(result.success, false);
      assert.match(result.error ?? "", /JSON object/i);

      const doc = await store.loadSkill(created.skillId!);
      assert.match(doc!.body, /1\. Keep/);
      assert.equal(doc!.version, 1);
    });

    it("rejects empty patch content", async () => {
      const store = await makeStore();
      const created = await store.create("test", "desc", "## Procedure\n1. Keep");

      const result = await store.patch(created.skillId!, "Procedure", "   ");
      assert.equal(result.success, false);
      assert.match(result.error ?? "", /required for patch/i);
      assert.equal((await store.loadSkill(created.skillId!))!.version, 1);
    });

    it("rejects patch content that injects section headers", async () => {
      const store = await makeStore();
      const created = await store.create("test", "desc", "## Procedure\n1. Keep\n\n## Pitfalls\n- Keep");

      const result = await store.patch(
        created.skillId!,
        "Procedure",
        "1. New\n\n## Pitfalls\n- Injected duplicate",
      );
      assert.equal(result.success, false);
      assert.match(result.error ?? "", /section headers/i);

      const doc = await store.loadSkill(created.skillId!);
      assert.equal(doc!.version, 1);
      assert.equal(doc!.body.match(/## Pitfalls/g)?.length, 1);
    });
  });

  describe("edit()", () => {
    it("replaces description and body", async () => {
      const store = await makeStore();
      const created = await store.create("test", "old desc", "## Old Body");

      const result = await store.edit(created.skillId!, "new desc", "## New Body");
      assert.ok(result.success, `edit failed: ${result.error}`);

      const doc = await store.loadSkill(created.skillId!);
      assert.strictEqual(doc!.description, "new desc");
      assert.ok(doc!.body.includes("## New Body"));
      assert.ok(!doc!.body.includes("## Old Body"));
      assert.strictEqual(doc!.version, 2);
    });
  });

  describe("move()", () => {
    it("moves a global skill into the active project scope", async () => {
      const store = await makeStore();
      const created = await store.create("move-me", "Reusable process", "## Procedure\n1. Do it", "global");

      const result = await store.move(created.skillId!, "project");
      assert.ok(result.success, `move failed: ${result.error}`);
      assert.strictEqual(result.skillId, "project:demo-project:move-me");
      await assert.rejects(fs.access(path.join(GLOBAL_SKILLS_DIR, "move-me", "SKILL.md")));
      await fs.access(path.join(PROJECT_SKILLS_DIR, "move-me", "SKILL.md"));
    });

    it("moves a project skill into global scope", async () => {
      const store = await makeStore();
      const created = await store.create("repo-runbook", "Project process", "## Procedure\n1. Run it", "project");

      const result = await store.move(created.skillId!, "global");
      assert.ok(result.success, `move failed: ${result.error}`);
      assert.strictEqual(result.skillId, "global:repo-runbook");
      await assert.rejects(fs.access(path.join(PROJECT_SKILLS_DIR, "repo-runbook", "SKILL.md")));
      await fs.access(path.join(GLOBAL_SKILLS_DIR, "repo-runbook", "SKILL.md"));
    });

    it("blocks move when destination scope already has the same slug", async () => {
      const store = await makeStore();
      const globalSkill = await store.create("same-name", "global skill", "body", "global");
      const projectSkill = await store.create("same-name", "project skill", "body", "project");

      const result = await store.move(globalSkill.skillId!, "project");
      assert.ok(!result.success);
      assert.strictEqual(result.conflictType, "scope-conflict");
      assert.ok(result.error?.includes("already exists"));

      const globalDoc = await store.loadSkill(globalSkill.skillId!);
      const projectDoc = await store.loadSkill(projectSkill.skillId!);
      assert.ok(globalDoc);
      assert.ok(projectDoc);
    });

    it("returns an error when moving to project scope without an active project", async () => {
      const store = await makeStore(false);
      const created = await store.create("global-skill", "desc", "body", "global");

      const result = await store.move(created.skillId!, "project");
      assert.ok(!result.success);
      assert.ok(result.error?.includes("active project"));
    });

    it("describes the existing copy in plain terms and suggests an action the tool offers", async () => {
      const store = await makeStore();
      const globalSkill = await store.create("same-name", "global skill", "body", "global");
      await store.create("same-name", "project skill", "body", "project");

      const result = await store.move(globalSkill.skillId!, "project");

      assert.strictEqual(result.success, false);
      assert.strictEqual(result.conflictType, "scope-conflict");
      // The single-root case has no precedence to explain, and there is no
      // 'rename' action on the skill tool, so the conflict points at 'update'.
      assert.strictEqual(result.suggestedAction, "update");
      assert.ok(!result.error!.includes("write root"), result.error);
      assert.ok(!result.error!.includes("rename"), result.error);
      assert.ok(result.error!.includes("update or delete the existing skill"), result.error);
    });
  });

  describe("write containment inside the project root", () => {
    it("refuses to create through a symlinked skill directory", async () => {
      const store = await makeStore();
      const outside = path.join(ROOT_DIR, "outside-repo");
      await fs.mkdir(outside, { recursive: true });
      await fs.mkdir(PROJECT_SKILLS_DIR, { recursive: true });
      await fs.symlink(outside, path.join(PROJECT_SKILLS_DIR, "escaped"));

      const result = await store.create("Escaped", "Would write outside", "body", "project");

      // A symlink at <root>/<slug> would make the write land outside the root.
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.conflictType, "duplicate");
      assert.ok(result.error!.includes("symbolic link"), result.error);
      await assert.rejects(fs.access(path.join(outside, "SKILL.md")));
    });

    it("treats a non-skill entry at the destination path as a conflict", async () => {
      const store = await makeStore();
      await fs.mkdir(path.join(PROJECT_SKILLS_DIR, "taken"), { recursive: true });

      const result = await store.create("Taken", "Collides with a directory", "body", "project");

      assert.strictEqual(result.success, false);
      assert.strictEqual(result.conflictType, "duplicate");
      assert.ok(result.error!.includes("already exists as a directory"), result.error);
    });

    it("refuses to move into a symlinked destination directory", async () => {
      const store = await makeStore();
      const created = await store.create("move-me", "Reusable process", "## Procedure\n1. Do it", "global");
      const outside = path.join(ROOT_DIR, "outside-repo");
      await fs.mkdir(outside, { recursive: true });
      await fs.symlink(outside, path.join(PROJECT_SKILLS_DIR, "move-me"));

      const result = await store.move(created.skillId!, "project");

      assert.strictEqual(result.success, false);
      assert.strictEqual(result.conflictType, "scope-conflict");
      assert.ok(result.error!.includes("symbolic link"), result.error);
      await assert.rejects(fs.access(path.join(outside, "SKILL.md")));
      await fs.access(path.join(GLOBAL_SKILLS_DIR, "move-me", "SKILL.md"));
    });

    it("refuses a symlinked write root that resolves outside the worktree", async () => {
      const store = await makeStore();
      const worktree = path.join(ROOT_DIR, "worktree");
      await fs.mkdir(worktree, { recursive: true });
      const outside = path.join(ROOT_DIR, "outside-repo");
      await fs.mkdir(outside, { recursive: true });
      // `.agents/skills` itself is the symlink: containment must be checked
      // against the worktree, not against the link's own target.
      const repoDir = path.join(worktree, ".agents", "skills");
      await fs.mkdir(path.dirname(repoDir), { recursive: true });
      await fs.symlink(outside, repoDir);
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], {
        createWriteRootOnStart: false,
        repoWriteRoot: { boundary: worktree, trusted: true },
      });

      const result = await store.create("Outside", "Escapes the worktree", "body", "project");

      assert.strictEqual(result.success, false);
      assert.ok(result.error!.includes(`resolves to ${await fs.realpath(outside)}`), result.error);
      await assert.rejects(fs.access(path.join(outside, "outside", "SKILL.md")));
    });

    it("checks containment before creating anything under a symlinked ancestor", async () => {
      const store = await makeStore();
      const worktree = path.join(ROOT_DIR, "worktree");
      await fs.mkdir(worktree, { recursive: true });
      const outside = path.join(ROOT_DIR, "outside-repo");
      await fs.mkdir(outside, { recursive: true });
      // `.agents` is the symlink and `skills` does not exist yet: a mkdir -p
      // before the boundary check would refuse the write but leave an empty
      // skills/ folder at the link's target. The nearest existing ancestor
      // must be resolved instead, before anything is created.
      await fs.symlink(outside, path.join(worktree, ".agents"));
      const repoDir = path.join(worktree, ".agents", "skills");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], {
        createWriteRootOnStart: false,
        repoWriteRoot: { boundary: worktree, trusted: true },
      });

      const result = await store.create("Outside", "Escapes the worktree", "body", "project");

      assert.strictEqual(result.success, false);
      assert.ok(result.error!.includes(`resolves to ${path.join(await fs.realpath(outside), "skills")}`), result.error);
      await assert.rejects(fs.access(path.join(outside, "skills")));
      assert.deepStrictEqual(await fs.readdir(outside), [], "nothing may be created at the link target");
    });

    it("cleans up the destination directory when the rename fails", async () => {
      const store = await makeStore();
      const created = await store.create("stuck", "Reusable process", "## Procedure\n1. Do it", "global");
      const sourceDir = path.join(GLOBAL_SKILLS_DIR, "stuck");
      // Read-only directories do not block rename on Windows, so inject the
      // same-filesystem rename failure through the builtin module export that
      // both the store and this test import.
      const fsPromises = createRequire(import.meta.url)("node:fs/promises") as {
        rename: typeof fs.rename;
      };
      const originalRename = fsPromises.rename;
      fsPromises.rename = async (from, to) => {
        if (path.resolve(String(from)) === path.join(sourceDir, "SKILL.md")) {
          throw Object.assign(new Error("injected rename failure"), { code: "EACCES" });
        }
        return originalRename(from, to);
      };
      syncBuiltinESMExports();
      let result;
      try {
        result = await store.move(created.skillId!, "project");
      } finally {
        fsPromises.rename = originalRename;
        syncBuiltinESMExports();
      }

      assert.strictEqual(result.success, false);
      assert.ok(result.error!.includes("failed before copy"), result.error);
      // The directory prepareWriteDirectory created must not survive: a retry
      // would otherwise fail "already exists" on an empty directory.
      await assert.rejects(fs.access(path.join(PROJECT_SKILLS_DIR, "stuck")));

      const retried = await store.move(created.skillId!, "project");
      assert.ok(retried.success, `retry failed: ${retried.error}`);
      await fs.access(path.join(PROJECT_SKILLS_DIR, "stuck", "SKILL.md"));
    });
  });

  describe("repo write trust gate", () => {
    it("refuses every write into an untrusted repo root", async () => {
      const store = await makeStore();
      const worktree = path.join(ROOT_DIR, "worktree");
      await fs.mkdir(worktree, { recursive: true });
      const repoDir = path.join(worktree, ".agents", "skills");
      await fs.mkdir(repoDir, { recursive: true });
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], {
        createWriteRootOnStart: false,
        repoWriteRoot: { boundary: worktree, trusted: false },
      });

      const created = await store.create("Blocked", "Untrusted write", "body", "project");

      assert.strictEqual(created.success, false);
      assert.match(created.error!, /has not trusted this project/);
      // Nothing is written, and nothing silently lands in the home store.
      await assert.rejects(fs.access(path.join(repoDir, "blocked")));
      await assert.rejects(fs.access(path.join(PROJECT_SKILLS_DIR, "blocked")));
    });

    it("refuses to move into an untrusted repo root", async () => {
      const store = await makeStore();
      const worktree = path.join(ROOT_DIR, "worktree");
      await fs.mkdir(worktree, { recursive: true });
      const repoDir = path.join(worktree, ".agents", "skills");
      await fs.mkdir(repoDir, { recursive: true });
      const globalSkill = await store.create("move-me", "Reusable process", "## Procedure\n1. Do it", "global");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], {
        createWriteRootOnStart: false,
        repoWriteRoot: { boundary: worktree, trusted: false },
      });

      const result = await store.move(globalSkill.skillId!, "project");

      assert.strictEqual(result.success, false);
      assert.match(result.error!, /has not trusted this project/);
      await fs.access(path.join(GLOBAL_SKILLS_DIR, "move-me", "SKILL.md"));
      await assert.rejects(fs.access(path.join(repoDir, "move-me")));
    });

    it("allows writes into a trusted repo root", async () => {
      const store = await makeStore();
      const worktree = path.join(ROOT_DIR, "worktree");
      await fs.mkdir(worktree, { recursive: true });
      const repoDir = path.join(worktree, ".agents", "skills");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], {
        createWriteRootOnStart: false,
        repoWriteRoot: { boundary: worktree, trusted: true },
      });

      const created = await store.create("Allowed", "Trusted write", "## Procedure\n1. New", "project");

      assert.ok(created.success, `create failed: ${created.error}`);
      await fs.access(path.join(repoDir, "allowed", "SKILL.md"));
    });
  });

  describe("repo read trust gate", () => {
    /**
     * A repo write root holding one skill on disk, plus a home-store project
     * skill and a global skill that must stay visible regardless of trust.
     */
    async function makeRepoStore(trusted: boolean): Promise<{ store: SkillStore; repoDir: string }> {
      const store = await makeStore();
      const worktree = path.join(ROOT_DIR, "worktree");
      const repoDir = path.join(worktree, ".agents", "skills");
      await fs.mkdir(path.join(repoDir, "repo-skill"), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, "repo-skill", "SKILL.md"),
        "---\nname: repo-skill\ndescription: Repo flow\n---\n\n## Procedure\n1. Repo step\n",
        "utf-8",
      );
      await store.create("Home Skill", "Home flow", "## Procedure\n1. Home step", "project");
      await store.create("Global Skill", "Global flow", "## Procedure\n1. Global step", "global");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], {
        createWriteRootOnStart: false,
        repoWriteRoot: { boundary: worktree, trusted },
      });
      return { store, repoDir };
    }

    it("loadIndex() hides repo skills in an untrusted project but keeps home and global skills", async () => {
      const { store, repoDir } = await makeRepoStore(false);

      for (const scope of [undefined, "project" as const]) {
        const index = await store.loadIndex(scope);
        const ids = index.map((skill) => skill.skillId);
        assert.ok(!ids.includes("project:demo-project:repo-skill"), `repo skill listed (scope=${scope})`);
        assert.ok(index.every((skill) => !skill.path.startsWith(repoDir + path.sep)), `repo path listed (scope=${scope})`);
        assert.ok(ids.includes("project:demo-project:home-skill"), "home-store skill must stay visible");
        if (!scope) assert.ok(ids.includes("global:global-skill"), "global skill must stay visible");
      }
    });

    it("loadSkill() returns null for a repo skill in an untrusted project", async () => {
      const { store } = await makeRepoStore(false);

      assert.strictEqual(await store.loadSkill("project:demo-project:repo-skill"), null);
      const home = await store.loadSkill("project:demo-project:home-skill");
      assert.ok(home, "home-store skill must stay readable");
      assert.ok(home!.body.includes("Home step"));
    });

    it("loadIndex() and loadSkill() still return repo skills when the project is trusted", async () => {
      const { store } = await makeRepoStore(true);

      const index = await store.loadIndex();
      assert.ok(index.map((skill) => skill.skillId).includes("project:demo-project:repo-skill"));
      const doc = await store.loadSkill("project:demo-project:repo-skill");
      assert.ok(doc, "trusted repo skill must be readable");
      assert.ok(doc!.body.includes("Repo step"));
    });

    it("edits, deletes and moves of a hidden repo skill keep the actionable trust error", async () => {
      const { store, repoDir } = await makeRepoStore(false);
      const skillId = "project:demo-project:repo-skill";
      const filePath = path.join(repoDir, "repo-skill", "SKILL.md");
      const before = await readFile(filePath);

      const patched = await store.patch(skillId, "Procedure", "1. Tampered");
      assert.strictEqual(patched.success, false);
      assert.match(patched.error!, /has not trusted this project/);

      const edited = await store.edit(skillId, "Tampered", "## Procedure\n1. Tampered");
      assert.strictEqual(edited.success, false);
      assert.match(edited.error!, /has not trusted this project/);

      const moved = await store.move(skillId, "global");
      assert.strictEqual(moved.success, false);
      assert.match(moved.error!, /has not trusted this project/);

      const deleted = await store.delete(skillId);
      assert.strictEqual(deleted.success, false);
      assert.match(deleted.error!, /has not trusted this project/);

      assert.strictEqual(await readFile(filePath), before, "the hidden repo skill must be untouched");
    });

    it("create does not report a hidden repo skill as a duplicate", async () => {
      const { store } = await makeRepoStore(false);

      const created = await store.create("Repo Skill", "Same slug as the hidden repo skill", "body", "project");

      assert.strictEqual(created.success, false);
      assert.match(created.error!, /has not trusted this project/);
    });

    it("home-store project skills stay editable while the repo root is untrusted", async () => {
      const { store } = await makeRepoStore(false);

      const patched = await store.patch("project:demo-project:home-skill", "Procedure", "1. Updated home step");

      assert.ok(patched.success, `home-store patch failed: ${patched.error}`);
      const doc = await store.loadSkill("project:demo-project:home-skill");
      assert.ok(doc!.body.includes("Updated home step"));
    });
  });

  describe("lazy project write root", () => {
    it("does not create the repo root at session start but does on first create", async () => {
      const store = await makeStore();
      const repoDir = path.join(ROOT_DIR, "repo-skills");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], { createWriteRootOnStart: false });

      await store.ensureDiscoveredRoots();
      // The directory's existence is what makes Pi ask to trust the project, so
      // an empty <repo>/.pi/skills must not be created here.
      await assert.rejects(fs.access(repoDir));

      const created = await store.create("Repo Flow", "Team-shared flow", "## Procedure\n1. New", "project");
      assert.ok(created.success, `create failed: ${created.error}`);
      await fs.access(path.join(repoDir, "repo-flow", "SKILL.md"));
    });

    it("still creates the home store at session start", async () => {
      const store = await makeStore();
      const homeDir = path.join(ROOT_DIR, "home-skills");
      store.setProjectContext("demo-project", homeDir);

      await store.ensureDiscoveredRoots();
      await fs.access(homeDir);
    });
  });

  describe("frontmatter round-trip on hand-written skills", () => {
    const handWritten = [
      "---",
      "name: hand-written",
      "description: >-",
      "  Release the desktop app with the signed build",
      "  and the notarized DMG",
      "license: MIT",
      "allowed-tools: Bash, Read",
      "metadata:",
      "  owner: platform",
      '  reviewed: "2026-01-05"',
      "disable-model-invocation: true",
      "---",
      "## Procedure",
      "1. Old step",
    ].join("\n");

    async function writeHandWritten(): Promise<string> {
      const dir = path.join(PROJECT_SKILLS_DIR, "hand-written");
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, "SKILL.md");
      await fs.writeFile(file, handWritten, "utf-8");
      return file;
    }

    it("keeps keys the extension does not model when patching", async () => {
      const file = await writeHandWritten();
      const store = await makeStore();

      const result = await store.patch("project:demo-project:hand-written", "Procedure", "1. New step");
      assert.ok(result.success, `patch failed: ${result.error}`);

      const raw = await readFile(file);
      assert.ok(raw.includes("1. New step"));
      assert.ok(raw.includes("license: MIT"), raw);
      assert.ok(raw.includes("allowed-tools: Bash, Read"), raw);
      assert.ok(raw.includes("metadata:\n  owner: platform\n  reviewed: \"2026-01-05\""), raw);
      assert.ok(raw.includes("disable-model-invocation: true"), raw);
      // A folded description must stay folded, not become the literal ">-".
      assert.ok(raw.includes("description: >-\n  Release the desktop app with the signed build"), raw);
      assert.ok(!raw.includes('description: ">-"'), raw);

      const doc = await store.loadSkill("project:demo-project:hand-written");
      assert.strictEqual(
        doc!.description,
        "Release the desktop app with the signed build and the notarized DMG",
      );
      assert.strictEqual(doc!.version, 2);
    });

    it("updates a folded description without dropping the rest of the frontmatter", async () => {
      const file = await writeHandWritten();
      const store = await makeStore();

      const result = await store.edit("project:demo-project:hand-written", "Ship the notarized build", "");
      assert.ok(result.success, `update failed: ${result.error}`);

      const raw = await readFile(file);
      assert.ok(raw.includes('description: "Ship the notarized build"'), raw);
      assert.ok(!raw.includes('description: ">-"'), raw);
      assert.ok(raw.includes("license: MIT"), raw);
      assert.ok(raw.includes("allowed-tools: Bash, Read"), raw);
      assert.ok(raw.includes("  owner: platform"), raw);
      assert.ok(raw.includes("disable-model-invocation: true"), raw);
    });

    it("adds a frontmatter block to a skill that has none", async () => {
      const dir = path.join(PROJECT_SKILLS_DIR, "plain");
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, "SKILL.md");
      await fs.writeFile(file, "## Procedure\n1. Plain", "utf-8");
      const store = await makeStore();

      const result = await store.patch("project:demo-project:plain", "Procedure", "1. New");
      assert.ok(result.success, `patch failed: ${result.error}`);

      const raw = await readFile(file);
      assert.ok(raw.includes('name: "plain"'), raw);
      assert.ok(raw.includes("1. New"), raw);
    });

    it("refuses to edit a file whose frontmatter cannot round-trip", async () => {
      const dir = path.join(PROJECT_SKILLS_DIR, "broken");
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, "SKILL.md");
      await fs.writeFile(file, "---\nname: broken\n## Procedure\n1. No closing delimiter", "utf-8");
      const store = await makeStore();

      const result = await store.patch("project:demo-project:broken", "Procedure", "1. New");

      assert.strictEqual(result.success, false);
      assert.ok(result.error!.includes("frontmatter"), result.error);
      assert.strictEqual(
        await readFile(file),
        "---\nname: broken\n## Procedure\n1. No closing delimiter",
      );
    });

    it("keeps a plain scalar's indented continuation lines from being orphaned", async () => {
      const dir = path.join(PROJECT_SKILLS_DIR, "plain-multiline");
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, "SKILL.md");
      await fs.writeFile(file, [
        "---",
        "name: plain-multiline",
        "description: first line",
        "  continues here",
        "license: MIT",
        "---",
        "## Procedure",
        "1. Old",
      ].join("\n"), "utf-8");
      const store = await makeStore();

      const patched = await store.patch("project:demo-project:plain-multiline", "Procedure", "1. New");
      assert.ok(patched.success, `patch failed: ${patched.error}`);
      // An unchanged description keeps its YAML plain multi-line form.
      assert.ok((await readFile(file)).includes("description: first line\n  continues here"));

      const doc = await store.loadSkill("project:demo-project:plain-multiline");
      assert.strictEqual(doc!.description, "first line continues here");

      const updated = await store.edit("project:demo-project:plain-multiline", "second line", "");
      assert.ok(updated.success, `update failed: ${updated.error}`);
      const raw = await readFile(file);
      // Replacing the key must take its continuation lines with it, or the file
      // becomes invalid YAML (`description: "second line"` + dangling indent).
      assert.ok(raw.includes('description: "second line"'), raw);
      assert.ok(!raw.includes("  continues here"), raw);
      assert.ok(raw.includes("license: MIT"), raw);
    });

    it("leaves an unchanged created key exactly as written", async () => {
      const dir = path.join(PROJECT_SKILLS_DIR, "dated");
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, "SKILL.md");
      await fs.writeFile(file, [
        "---",
        "name: dated",
        "description: dated skill",
        "created: 2026-01-05",
        "---",
        "## Procedure",
        "1. Old",
      ].join("\n"), "utf-8");
      const store = await makeStore();

      const result = await store.patch("project:demo-project:dated", "Procedure", "1. New");
      assert.ok(result.success, `patch failed: ${result.error}`);

      const raw = await readFile(file);
      assert.ok(raw.includes("created: 2026-01-05"), raw);
      assert.ok(!raw.includes('created: "2026-01-05"'), raw);
    });

    it("preserves CRLF line endings", async () => {
      const dir = path.join(PROJECT_SKILLS_DIR, "crlf");
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, "SKILL.md");
      const source = [
        "---",
        "name: crlf",
        "description: crlf skill",
        "license: MIT",
        "---",
        "## Procedure",
        "1. Old",
      ].join("\r\n");
      await fs.writeFile(file, source, "utf-8");
      const store = await makeStore();

      const result = await store.patch("project:demo-project:crlf", "Procedure", "1. New\n2. Then");
      assert.ok(result.success, `patch failed: ${result.error}`);

      const raw = await readFile(file);
      assert.ok(raw.endsWith("## Procedure\r\n1. New\r\n2. Then"), JSON.stringify(raw));
      assert.ok(raw.includes("license: MIT\r\n"), JSON.stringify(raw));
      // No mixed endings: every newline in the file is part of a CRLF pair.
      assert.strictEqual(raw.split("\r\n").length - 1, raw.split("\n").length - 1, JSON.stringify(raw));
    });
  });

  describe("delete()", () => {
    it("removes the skill file from disk", async () => {
      const store = await makeStore();
      const created = await store.create("to-delete", "desc", "body");

      const result = await store.delete(created.skillId!);
      assert.ok(result.success, `delete failed: ${result.error}`);

      const index = await store.loadIndex();
      assert.strictEqual(index.length, 0);
    });

    it("keeps duplicate slugs across scopes safe because ids differ", async () => {
      const store = await makeStore();
      const globalSkill = await store.create("same-name", "global", "body");
      const projectSkill = await store.create("same-name", "project", "body", "project");

      assert.ok(globalSkill.success);
      assert.ok(projectSkill.success);
      assert.notStrictEqual(globalSkill.skillId, projectSkill.skillId);

      const index = await store.loadIndex();
      assert.strictEqual(index.length, 2);
    });
  });

  describe("migration", () => {
    it("migrates legacy memory/skills/*.md files into global Pi skills", async () => {
      const legacyFile = path.join(LEGACY_SKILLS_DIR, "legacy-skill.md");
      await fs.writeFile(legacyFile, [
        "---",
        "name: Legacy Skill",
        "description: Legacy migrated skill",
        "version: 2",
        "created: 2026-01-01",
        "updated: 2026-01-02",
        "---",
        "## Procedure",
        "1. Do the legacy thing",
      ].join("\n"), "utf-8");

      const store = await makeStore();
      const result = await store.migrateLegacySkills();

      assert.strictEqual(result.migrated, 1);
      const migratedPath = path.join(GLOBAL_SKILLS_DIR, "legacy-skill", "SKILL.md");
      const raw = await readFile(migratedPath);
      assert.ok(raw.includes('name: "legacy-skill"'));
      assert.ok(raw.includes('display_name: "Legacy Skill"'));
      assert.ok(raw.includes('description: "Legacy migrated skill"'));
      assert.ok(raw.includes("1. Do the legacy thing"));
    });

    it("does not rerun after the sentinel is created", async () => {
      const legacyFile = path.join(LEGACY_SKILLS_DIR, "legacy-skill.md");
      await fs.writeFile(legacyFile, [
        "---",
        "name: legacy-skill",
        "description: Legacy migrated skill",
        "---",
        "body",
      ].join("\n"), "utf-8");

      const store = await makeStore();
      const first = await store.migrateLegacySkills();
      const second = await store.migrateLegacySkills();

      assert.strictEqual(first.migrated, 1);
      assert.strictEqual(second.migrated, 0);
    });

    it("does not overwrite an existing global skill unexpectedly", async () => {
      const existingDir = path.join(GLOBAL_SKILLS_DIR, "legacy-skill");
      await fs.mkdir(existingDir, { recursive: true });
      await fs.writeFile(path.join(existingDir, "SKILL.md"), [
        "---",
        "name: legacy-skill",
        "description: Existing global skill",
        "---",
        "# Existing",
      ].join("\n"), "utf-8");
      await fs.writeFile(path.join(LEGACY_SKILLS_DIR, "legacy-skill.md"), [
        "---",
        "name: legacy-skill",
        "description: Legacy version",
        "---",
        "# Legacy",
      ].join("\n"), "utf-8");

      const store = await makeStore();
      const result = await store.migrateLegacySkills();

      assert.strictEqual(result.migrated, 0);
      assert.strictEqual(result.skipped, 1);

      const raw = await readFile(path.join(existingDir, "SKILL.md"));
      assert.ok(raw.includes("Existing global skill"));
      assert.ok(!raw.includes("Legacy version"));
    });

    it("migrates flat markdown files under global skills root into SKILL.md folders", async () => {
      await fs.writeFile(path.join(GLOBAL_SKILLS_DIR, "flat-legacy.md"), [
        "---",
        "name: flat-legacy",
        "description: Flat legacy skill",
        "---",
        "# Flat Body",
      ].join("\n"), "utf-8");

      const store = await makeStore();
      const result = await store.migrateLegacySkills();

      assert.strictEqual(result.migrated, 1);
      await assert.rejects(fs.access(path.join(GLOBAL_SKILLS_DIR, "flat-legacy.md")));
      const migrated = await readFile(path.join(GLOBAL_SKILLS_DIR, "flat-legacy", "SKILL.md"));
      assert.ok(migrated.includes('description: "Flat legacy skill"'));
    });

    it("does not write the sentinel when warnings occur, so migration can retry", async () => {
      await fs.mkdir(path.join(LEGACY_SKILLS_DIR, "broken.md"), { recursive: true });
      const legacyFile = path.join(LEGACY_SKILLS_DIR, "legacy-skill.md");
      await fs.writeFile(legacyFile, [
        "---",
        "name: legacy-skill",
        "description: Legacy migrated skill",
        "---",
        "body",
      ].join("\n"), "utf-8");

      const store = await makeStore();
      const first = await store.migrateLegacySkills();

      assert.ok(first.warnings.length >= 1);
      await assert.rejects(fs.access(MIGRATION_SENTINEL));

      await fs.rm(path.join(LEGACY_SKILLS_DIR, "broken.md"), { recursive: true, force: true });
      const second = await store.migrateLegacySkills();
      assert.strictEqual(second.migrated, 0);
      await fs.access(MIGRATION_SENTINEL);
    });

  });

  describe("shadowing guard against Pi's own global skills root", () => {
    it("writes global skills to the extension directory, never Pi's root", async () => {
      const result = await (await makeStore()).create("deploy-service", "Deploy the service", "# Deploy", "global");

      assert.strictEqual(result.success, true);
      assert.ok((await readFile(path.join(GLOBAL_SKILLS_DIR, "deploy-service", "SKILL.md"))).includes("# Deploy"));
      // Skills the user installed themselves stay untouched by ours (#126).
      await assert.rejects(fs.access(path.join(PI_GLOBAL_SKILLS_DIR, "deploy-service")));
    });

    it("refuses a global name Pi already loads instead of writing a shadowed copy", async () => {
      const theirs = path.join(PI_GLOBAL_SKILLS_DIR, "swarm-decompose");
      await fs.mkdir(theirs, { recursive: true });
      await fs.writeFile(path.join(theirs, "SKILL.md"), "---\nname: \"swarm-decompose\"\n---\n# Theirs", "utf-8");

      const result = await (await makeStore()).create("swarm-decompose", "Decompose a swarm", "# Ours", "global");

      // Pi loads its own root first, so writing here would succeed on disk and
      // change nothing about the agent's behaviour — the #125 write-loss bug.
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.conflictType, "name-collision");
      assert.ok(result.error?.includes(path.join(theirs, "SKILL.md")));
      await assert.rejects(fs.access(path.join(GLOBAL_SKILLS_DIR, "swarm-decompose")));
      assert.ok((await readFile(path.join(theirs, "SKILL.md"))).includes("# Theirs"));
    });

    it("still allows a project skill to reuse a name taken in Pi's global root", async () => {
      const theirs = path.join(PI_GLOBAL_SKILLS_DIR, "run-tests");
      await fs.mkdir(theirs, { recursive: true });
      await fs.writeFile(path.join(theirs, "SKILL.md"), "---\nname: \"run-tests\"\n---\n# Theirs", "utf-8");

      const result = await (await makeStore()).create("run-tests", "Run this repo's tests", "# Ours", "project");

      // Project skills are a different scope; only the global root collides.
      assert.strictEqual(result.success, true);
      assert.ok((await readFile(path.join(PROJECT_SKILLS_DIR, "run-tests", "SKILL.md"))).includes("# Ours"));
    });
  });

  describe("dynamic project context", () => {
    it("can retarget project skill creation to a new project directory", async () => {
      const store = await makeStore();
      const altProjectDir = path.join(ROOT_DIR, "another-project-skills");
      store.setProjectContext("another-project", altProjectDir);

      const result = await store.create(
        "Deploy Another Project",
        "Project-specific deploy flow",
        "## Procedure\n1. Run npm run deploy",
        "project",
      );

      assert.ok(result.success, `create failed: ${result.error}`);
      assert.strictEqual(result.skillId, "project:another-project:deploy-another-project");
      await fs.access(path.join(altProjectDir, "deploy-another-project", "SKILL.md"));
    });
  });

  describe("project read roots (repo skills location)", () => {
    it("creates in the write root but still lists skills from read roots", async () => {
      const store = await makeStore();
      await store.create("Legacy Flow", "Stored before the switch", "## Procedure\n1. Old", "project");

      const repoDir = path.join(ROOT_DIR, "repo-skills");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR]);

      const created = await store.create("Repo Flow", "Team-shared flow", "## Procedure\n1. New", "project");
      assert.ok(created.success, `create failed: ${created.error}`);
      await fs.access(path.join(repoDir, "repo-flow", "SKILL.md"));

      const index = await store.loadIndex("project");
      assert.strictEqual(index.length, 2);
      assert.ok(index.some((skill) => skill.skillId === "project:demo-project:legacy-flow"));
      assert.ok(index.some((skill) => skill.skillId === "project:demo-project:repo-flow"));
    });

    it("prefers the write root on a same-slug conflict", async () => {
      const store = await makeStore();
      await store.create("Shared Name", "Home copy", "## Procedure\n1. Home", "project");

      const repoDir = path.join(ROOT_DIR, "repo-skills");
      await fs.mkdir(path.join(repoDir, "shared-name"), { recursive: true });
      await fs.writeFile(path.join(repoDir, "shared-name", "SKILL.md"), [
        "---",
        'name: "shared-name"',
        'description: "Repo copy"',
        "---",
        "## Procedure",
        "1. Repo",
      ].join("\n"), "utf-8");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR]);

      const index = await store.loadIndex("project");
      assert.strictEqual(index.length, 1);
      const doc = await store.loadSkill("project:demo-project:shared-name");
      assert.ok(doc);
      assert.strictEqual(doc!.path, path.join(repoDir, "shared-name", "SKILL.md"));
      assert.ok(doc!.body.includes("1. Repo"));
    });

    it("blocks duplicate creation across roots", async () => {
      const store = await makeStore();
      await store.create("Shared Name", "Home copy", "## Procedure\n1. Home", "project");

      const repoDir = path.join(ROOT_DIR, "repo-skills");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR]);

      const result = await store.create("Shared Name", "Repo copy", "## Procedure\n1. Repo", "project");
      assert.strictEqual(result.success, false);
      assert.ok(result.error!.includes("already exists"));
      assert.strictEqual(result.conflictType, "duplicate");
    });

    it("patches a read-root skill in place without moving it", async () => {
      const store = await makeStore();
      const created = await store.create("Legacy Flow", "Stored before the switch", "## Procedure\n1. Old", "project");

      const repoDir = path.join(ROOT_DIR, "repo-skills");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR]);

      const result = await store.patch(created.skillId!, "Procedure", "1. Updated");
      assert.ok(result.success, `patch failed: ${result.error}`);

      const doc = await store.loadSkill(created.skillId!);
      assert.ok(doc);
      assert.strictEqual(doc!.path, path.join(PROJECT_SKILLS_DIR, "legacy-flow", "SKILL.md"));
      assert.ok(doc!.body.includes("1. Updated"));
      await assert.rejects(fs.access(path.join(repoDir, "legacy-flow", "SKILL.md")));
    });

    it("deleting a read-root skill prunes its empty parent directories", async () => {
      const store = await makeStore();
      const created = await store.create("Legacy Flow", "Stored before the switch", "## Procedure\n1. Old", "project");

      const repoDir = path.join(ROOT_DIR, "repo-skills");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR]);

      const result = await store.delete(created.skillId!);
      assert.ok(result.success, `delete failed: ${result.error}`);
      await assert.rejects(fs.access(path.join(PROJECT_SKILLS_DIR, "legacy-flow")));
      await fs.access(PROJECT_SKILLS_DIR);
    });

    it("refuses a move that would shadow a home-store project skill from the write root", async () => {
      const store = await makeStore();
      const homeSkill = await store.create("shared-flow", "Home copy", "## Procedure\n1. Home", "project");
      assert.ok(homeSkill.success, `create failed: ${homeSkill.error}`);
      const homePath = path.join(PROJECT_SKILLS_DIR, "shared-flow", "SKILL.md");

      const repoDir = path.join(ROOT_DIR, "repo-skills");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR], {
        rootLabels: {
          [path.resolve(repoDir)]: "the repo's .pi/skills root",
          [path.resolve(PROJECT_SKILLS_DIR)]: "the home projects-memory store",
        },
        createWriteRootOnStart: false,
      });

      const globalSkill = await store.create("shared-flow", "Global copy", "## Procedure\n1. Global", "global");
      assert.ok(globalSkill.success, `create failed: ${globalSkill.error}`);

      const result = await store.move(globalSkill.skillId!, "project");

      // The write root wins de-duplication, so moving here would make the home
      // copy invisible instead of surfacing the conflict (#329).
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.conflictType, "scope-conflict");
      assert.deepStrictEqual(result.similarSkillIds, ["project:demo-project:shared-flow"]);
      assert.strictEqual(result.suggestedAction, "update");
      assert.ok(result.error!.includes(homePath), `error should name the home copy: ${result.error}`);
      assert.ok(result.error!.includes("the home projects-memory store"), result.error);
      assert.ok(result.error!.includes("would be invisible"), result.error);

      await assert.rejects(fs.access(path.join(repoDir, "shared-flow", "SKILL.md")));
      await fs.access(path.join(GLOBAL_SKILLS_DIR, "shared-flow", "SKILL.md"));
      assert.ok((await readFile(homePath)).includes("1. Home"));
    });

    it("moves into the write root when no other project root holds the slug", async () => {
      const store = await makeStore();
      const repoDir = path.join(ROOT_DIR, "repo-skills");
      store.setProjectContext("demo-project", repoDir, [PROJECT_SKILLS_DIR]);

      const globalSkill = await store.create("repo-moved", "Global copy", "## Procedure\n1. Global", "global");
      assert.ok(globalSkill.success, `create failed: ${globalSkill.error}`);

      const result = await store.move(globalSkill.skillId!, "project");
      assert.ok(result.success, `move failed: ${result.error}`);
      assert.strictEqual(result.path, path.join(repoDir, "repo-moved", "SKILL.md"));
      await fs.access(path.join(repoDir, "repo-moved", "SKILL.md"));
      await assert.rejects(fs.access(path.join(GLOBAL_SKILLS_DIR, "repo-moved", "SKILL.md")));
      await assert.rejects(fs.access(path.join(PROJECT_SKILLS_DIR, "repo-moved", "SKILL.md")));
    });
  });
});
