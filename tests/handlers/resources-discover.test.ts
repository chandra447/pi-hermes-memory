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
  function makeStore(): SkillStore {
    return new SkillStore({
      globalSkillsDir: "/tmp/global-skills",
      projectSkillsDir: null,
      projectName: null,
      legacySkillsDir: "/tmp/legacy-skills",
      migrationSentinelPath: "/tmp/.skills-migrated",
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

  it("writes to <worktreeRoot>/.pi/skills and keeps the home store readable once the root exists", () => {
    const { root, repo, name } = makeRepo();
    try {
      const store = makeStore();
      const repoDir = path.join(repo, ".pi", "skills");
      const homeDir = path.join(AGENT_ROOT, "projects-memory", name, "skills");
      // Contributed only when it exists: a missing repo root adds nothing, and
      // creating it here would trigger Pi's project-trust prompt early.
      const before = resolveProjectSkillDiscovery(store, "projects-memory", repo, "repo");
      assert.deepStrictEqual(before, { skillPaths: ["/tmp/global-skills", homeDir] });

      fs.mkdirSync(repoDir, { recursive: true });
      const resource = resolveProjectSkillDiscovery(store, "projects-memory", repo, "repo");

      assert.deepStrictEqual(resource, { skillPaths: ["/tmp/global-skills", repoDir, homeDir] });
      assert.strictEqual(store.getProjectName(), name);
      assert.strictEqual(store.getProjectSkillsDir(), repoDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the repo root out of an untrusted project", () => {
    const { root, repo, name } = makeRepo();
    try {
      const repoDir = path.join(repo, ".pi", "skills");
      fs.mkdirSync(repoDir, { recursive: true });
      const store = makeStore();

      const resource = resolveProjectSkillDiscovery(store, "projects-memory", repo, "repo", false);
      const homeDir = path.join(AGENT_ROOT, "projects-memory", name, "skills");

      // Pi loads `.pi/skills` only after the project is trusted, so an
      // untrusted repository must not see its skills load through us either —
      // and writes fall back to the home store rather than a root Pi ignores.
      assert.deepStrictEqual(resource, { skillPaths: ["/tmp/global-skills", homeDir] });
      assert.strictEqual(store.getProjectSkillsDir(), homeDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves the worktree top from a subdirectory", () => {
    const { root, repo, name } = makeRepo();
    try {
      const subdir = path.join(repo, "packages", "api");
      fs.mkdirSync(subdir, { recursive: true });
      const repoDir = path.join(repo, ".pi", "skills");
      fs.mkdirSync(repoDir, { recursive: true });
      const store = makeStore();
      const resource = resolveProjectSkillDiscovery(store, "projects-memory", subdir, "repo");
      const homeDir = path.join(AGENT_ROOT, "projects-memory", name, "skills");

      assert.deepStrictEqual(resource, { skillPaths: ["/tmp/global-skills", repoDir, homeDir] });
      assert.strictEqual(store.getProjectSkillsDir(), repoDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to the home store outside a Git repository", () => {
    const store = makeStore();
    const resource = resolveProjectSkillDiscovery(store, "projects-memory", "/tmp/demo-repo", "repo");
    const expectedPath = path.join(AGENT_ROOT, "projects-memory", "demo-repo", "skills");

    assert.deepStrictEqual(resource, { skillPaths: ["/tmp/global-skills", expectedPath] });
    assert.strictEqual(store.getProjectSkillsDir(), expectedPath);
  });

  it("contributes only the global root for the home directory", () => {
    const store = makeStore();
    const resource = resolveProjectSkillDiscovery(store, "projects-memory", os.homedir(), "repo");

    assert.deepStrictEqual(resource, { skillPaths: ["/tmp/global-skills"] });
    assert.strictEqual(store.getProjectName(), null);
    assert.strictEqual(store.getProjectSkillsDir(), null);
  });

  it("home mode inside a repository keeps the default layout", () => {
    const { root, repo, name } = makeRepo();
    try {
      const store = makeStore();
      const resource = resolveProjectSkillDiscovery(store, "projects-memory", repo);
      const homeDir = path.join(AGENT_ROOT, "projects-memory", name, "skills");

      assert.deepStrictEqual(resource, { skillPaths: ["/tmp/global-skills", homeDir] });
      assert.strictEqual(store.getProjectSkillsDir(), homeDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("handler forwards the configured location and Pi's trust decision", async () => {
    const { root, repo, name } = makeRepo();
    try {
      const repoDir = path.join(repo, ".pi", "skills");
      fs.mkdirSync(repoDir, { recursive: true });
      const homeDir = path.join(AGENT_ROOT, "projects-memory", name, "skills");

      const run = async (trusted: boolean): Promise<unknown> => {
        const store = makeStore();
        const handlers: Record<string, Function> = {};
        const pi = {
          on: (event: string, handler: Function) => {
            handlers[event] = handler;
          },
        } as any;
        registerProjectSkillDiscoveryHandler(pi, store, "projects-memory", "repo");
        return handlers.resources_discover({ cwd: repo }, { isProjectTrusted: () => trusted });
      };

      assert.deepStrictEqual(await run(true), { skillPaths: ["/tmp/global-skills", repoDir, homeDir] });
      assert.deepStrictEqual(await run(false), { skillPaths: ["/tmp/global-skills", homeDir] });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
