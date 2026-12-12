import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProjectSkillDiscovery, registerProjectSkillDiscoveryHandler } from "../../src/index.js";
import { AGENT_ROOT } from "../../src/paths.js";
import { SkillStore } from "../../src/store/skill-store.js";

describe("resources_discover skill path resolution", () => {
  it("registers resources_discover and returns skillPaths from handler", async () => {
    const store = new SkillStore({
      globalSkillsDir: "/tmp/global-skills",
      projectSkillsDir: null,
      projectName: null,
      legacySkillsDir: "/tmp/legacy-skills",
      migrationSentinelPath: "/tmp/.skills-migrated",
    });

    const handlers: Record<string, Function> = {};
    const pi = {
      on: (event: string, handler: Function) => {
        handlers[event] = handler;
      },
    } as any;

    registerProjectSkillDiscoveryHandler(pi, store, "projects-memory");
    assert.ok(typeof handlers.resources_discover === "function");

    const result = await handlers.resources_discover({ cwd: "/tmp/demo-repo" }, {});
    const expectedPath = path.join(AGENT_ROOT, "projects-memory", "demo-repo", "skills");

    assert.deepStrictEqual(result, { skillPaths: ["/tmp/global-skills", expectedPath] });
  });

  it("returns project skillPaths and updates skill store context", () => {
    const store = new SkillStore({
      globalSkillsDir: "/tmp/global-skills",
      projectSkillsDir: null,
      projectName: null,
      legacySkillsDir: "/tmp/legacy-skills",
      migrationSentinelPath: "/tmp/.skills-migrated",
    });

    const cwd = "/tmp/demo-repo";
    const resource = resolveProjectSkillDiscovery(store, "projects-memory", cwd);
    const expectedPath = path.join(AGENT_ROOT, "projects-memory", "demo-repo", "skills");

    assert.deepStrictEqual(resource, { skillPaths: ["/tmp/global-skills", expectedPath] });
    assert.strictEqual(store.getProjectName(), "demo-repo");
    assert.strictEqual(store.getProjectSkillsDir(), expectedPath);
  });

  it("contributes no skill path when cwd is not a project", () => {
    const store = new SkillStore({
      globalSkillsDir: "/tmp/global-skills",
      projectSkillsDir: "/tmp/old-project",
      projectName: "old-project",
      legacySkillsDir: "/tmp/legacy-skills",
      migrationSentinelPath: "/tmp/.skills-migrated",
    });

    const resource = resolveProjectSkillDiscovery(store, "projects-memory", os.homedir());

    // Outside a project only the extension's own global root is contributed.
    // It is a directory of ours, kept apart from the skills a user installed
    // themselves, so Pi has to be told about it (#126).
    assert.deepStrictEqual(resource, { skillPaths: ["/tmp/global-skills"] });
    assert.strictEqual(store.getProjectName(), null);
    assert.strictEqual(store.getProjectSkillsDir(), null);
  });
});

describe("projectSkillsLocation repo mode", () => {
  function makeStore(root: string): SkillStore {
    return new SkillStore({
      globalSkillsDir: path.join(root, "global-skills"),
      piGlobalSkillsDir: path.join(root, "pi-global-skills"),
      projectSkillsDir: null,
      projectName: null,
      legacySkillsDir: path.join(root, "legacy-skills"),
      migrationSentinelPath: path.join(root, ".skills-migrated"),
    });
  }

  /** Unique repo name so detection never collides with a real projects-memory store. */
  function makeRepo(): { root: string; repo: string; name: string } {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hermes-discover-")));
    const name = `team-${path.basename(root)}`;
    const repo = path.join(root, name);
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, stdio: "ignore" });
    return { root, repo, name };
  }

  it("writes to <worktreeTop>/.agents/skills and contributes nothing for it", () => {
    const { root, repo, name } = makeRepo();
    try {
      const store = makeStore(root);
      const repoDir = path.join(repo, ".agents", "skills");
      const homeDir = path.join(AGENT_ROOT, "projects-memory", name, "skills");

      const resource = resolveProjectSkillDiscovery(store, "projects-memory", repo, "repo", true);

      // Pi discovers `.agents/skills` itself (cwd plus ancestors up to the git
      // root, after the project is trusted), so the extension must not add it:
      // doing so is what bypassed trust for an untrusted repository.
      assert.deepStrictEqual(resource, {
        skillPaths: [path.join(root, "global-skills"), homeDir],
      });
      assert.strictEqual(store.getProjectName(), name);
      assert.strictEqual(store.getProjectSkillsDir(), repoDir);
      assert.strictEqual(fs.existsSync(repoDir), false, "the repo root is created on first create, not now");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("contributes nothing for the repo root whether or not the project is trusted", () => {
    const { root, repo } = makeRepo();
    try {
      const repoDir = path.join(repo, ".agents", "skills");
      fs.mkdirSync(repoDir, { recursive: true });
      const trustedStore = makeStore(root);
      const untrustedStore = makeStore(root);

      const trusted = resolveProjectSkillDiscovery(trustedStore, "projects-memory", repo, "repo", true);
      const untrusted = resolveProjectSkillDiscovery(untrustedStore, "projects-memory", repo, "repo", false);

      // Trust never changes what is contributed; it gates writes and reads of
      // the repo root (the read gate lives in SkillStore.collectLocations).
      assert.deepStrictEqual(trusted, untrusted);
      assert.ok(!trusted.skillPaths.includes(repoDir), "repo root must not be contributed");
      assert.strictEqual(trustedStore.getProjectSkillsDir(), repoDir);
      assert.strictEqual(untrustedStore.getProjectSkillsDir(), repoDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("hides repo skills from reads while untrusted and shows them once trusted", async () => {
    const { root, repo, name } = makeRepo();
    try {
      const repoDir = path.join(repo, ".agents", "skills");
      fs.mkdirSync(path.join(repoDir, "repo-skill"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, "repo-skill", "SKILL.md"),
        "---\nname: repo-skill\ndescription: Repo flow\n---\n\n## Procedure\n1. Repo step\n",
        "utf-8",
      );
      const skillId = `project:${name}:repo-skill`;

      const untrustedStore = makeStore(root);
      resolveProjectSkillDiscovery(untrustedStore, "projects-memory", repo, "repo", false);
      assert.strictEqual(await untrustedStore.loadSkill(skillId), null, "untrusted repo skill must not be readable");
      const untrustedIndex = await untrustedStore.loadIndex();
      assert.ok(!untrustedIndex.some((skill) => skill.skillId === skillId), "untrusted repo skill must not be listed");

      const trustedStore = makeStore(root);
      resolveProjectSkillDiscovery(trustedStore, "projects-memory", repo, "repo", true);
      const doc = await trustedStore.loadSkill(skillId);
      assert.ok(doc, "trusted repo skill must be readable");
      assert.ok(doc!.body.includes("Repo step"));
      const trustedIndex = await trustedStore.loadIndex();
      assert.ok(trustedIndex.some((skill) => skill.skillId === skillId), "trusted repo skill must be listed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("anchors on the worktree top from a subfolder instead of trusting the cwd", () => {
    const { root, repo, name } = makeRepo();
    try {
      const subdir = path.join(repo, "packages", "api");
      fs.mkdirSync(subdir, { recursive: true });
      const repoDir = path.join(repo, ".agents", "skills");
      const store = makeStore(root);

      const resource = resolveProjectSkillDiscovery(store, "projects-memory", subdir, "repo", true);
      const homeDir = path.join(AGENT_ROOT, "projects-memory", name, "skills");

      // Pi treats a cwd with no trust-requiring resources as trusted, so a
      // subfolder run is only safe because nothing repo-related is contributed
      // and the write still needs the project's trust.
      assert.deepStrictEqual(resource, {
        skillPaths: [path.join(root, "global-skills"), homeDir],
      });
      assert.strictEqual(store.getProjectSkillsDir(), repoDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("creates at the worktree top from a subfolder when the project is trusted", async () => {
    const { root, repo } = makeRepo();
    try {
      const subdir = path.join(repo, "packages", "api");
      fs.mkdirSync(subdir, { recursive: true });
      const store = makeStore(root);
      resolveProjectSkillDiscovery(store, "projects-memory", subdir, "repo", true);

      const created = await store.create("Sub Flow", "Team flow", "## Procedure\n1. New", "project");

      assert.ok(created.success, `create failed: ${created.error}`);
      const created1 = path.join(repo, ".agents", "skills", "sub-flow", "SKILL.md");
      assert.strictEqual(created.path, created1);
      assert.ok(fs.readFileSync(created1, "utf-8").includes("1. New"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a repo-mode create in an untrusted project instead of writing to the home store", async () => {
    const { root, repo, name } = makeRepo();
    try {
      const store = makeStore(root);
      resolveProjectSkillDiscovery(store, "projects-memory", repo, "repo", false);

      const created = await store.create("Untrusted Flow", "Should not be written", "## Procedure\n1. New", "project");

      assert.strictEqual(created.success, false);
      assert.match(created.error, /has not trusted this project/);
      assert.strictEqual(fs.existsSync(path.join(repo, ".agents", "skills")), false, "no repo write");
      assert.strictEqual(
        fs.existsSync(path.join(AGENT_ROOT, "projects-memory", name, "skills", "untrusted-flow")),
        false,
        "no silent home-store fallback",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to the home store outside a Git repository", () => {
    const { root } = makeRepo();
    try {
      const store = makeStore(root);
      const resource = resolveProjectSkillDiscovery(store, "projects-memory", "/tmp/demo-repo", "repo");
      const expectedPath = path.join(AGENT_ROOT, "projects-memory", "demo-repo", "skills");

      assert.deepStrictEqual(resource, {
        skillPaths: [path.join(root, "global-skills"), expectedPath],
      });
      assert.strictEqual(store.getProjectSkillsDir(), expectedPath);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("contributes only the global root for the home directory", () => {
    const { root } = makeRepo();
    try {
      const store = makeStore(root);
      const resource = resolveProjectSkillDiscovery(store, "projects-memory", os.homedir(), "repo");

      assert.deepStrictEqual(resource, { skillPaths: [path.join(root, "global-skills")] });
      assert.strictEqual(store.getProjectName(), null);
      assert.strictEqual(store.getProjectSkillsDir(), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("home mode inside a repository keeps the default layout", () => {
    const { root, repo, name } = makeRepo();
    try {
      const store = makeStore(root);
      const resource = resolveProjectSkillDiscovery(store, "projects-memory", repo);
      const homeDir = path.join(AGENT_ROOT, "projects-memory", name, "skills");

      assert.deepStrictEqual(resource, { skillPaths: [path.join(root, "global-skills"), homeDir] });
      assert.strictEqual(store.getProjectSkillsDir(), homeDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("handler takes trust from ctx, and a missing probe never grants a repo write", async () => {
    const { root, repo } = makeRepo();
    try {
      const repoDir = path.join(repo, ".agents", "skills");
      const run = async (ctx: unknown): Promise<{ result: unknown; store: SkillStore }> => {
        const store = makeStore(root);
        const handlers: Record<string, Function> = {};
        const pi = {
          on: (event: string, handler: Function) => {
            handlers[event] = handler;
          },
        } as any;
        registerProjectSkillDiscoveryHandler(pi, store, "projects-memory", "repo");
        const result = await handlers.resources_discover({ cwd: repo }, ctx);
        return { result, store };
      };

      const trusted = await run({ isProjectTrusted: () => true });
      const untrusted = await run({ isProjectTrusted: () => false });
      const noProbe = await run({});

      assert.deepStrictEqual(trusted.result, untrusted.result);
      assert.deepStrictEqual(trusted.result, noProbe.result);
      assert.strictEqual(trusted.store.getProjectSkillsDir(), repoDir);

      const written = await trusted.store.create("Trusted Flow", "Team flow", "## Procedure\n1. New", "project");
      assert.ok(written.success, `create failed: ${written.error}`);

      // No probe means "untrusted": a trust check must not fail open.
      const blocked = await noProbe.store.create("No Probe Flow", "Team flow", "## Procedure\n1. New", "project");
      assert.strictEqual(blocked.success, false);
      assert.match(blocked.error, /has not trusted this project/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
