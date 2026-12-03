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

  it("writes to <repoRoot>/.pi/skills and keeps the home store readable", () => {
    const { root, repo, name } = makeRepo();
    try {
      const store = makeStore();
      const resource = resolveProjectSkillDiscovery(store, "projects-memory", repo, "repo");
      const repoDir = path.join(repo, ".pi", "skills");
      const homeDir = path.join(AGENT_ROOT, "projects-memory", name, "skills");

      assert.deepStrictEqual(resource, { skillPaths: ["/tmp/global-skills", repoDir, homeDir] });
      assert.strictEqual(store.getProjectName(), name);
      assert.strictEqual(store.getProjectSkillsDir(), repoDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves the shared repo root from a subdirectory", () => {
    const { root, repo, name } = makeRepo();
    try {
      const subdir = path.join(repo, "packages", "api");
      fs.mkdirSync(subdir, { recursive: true });
      const store = makeStore();
      const resource = resolveProjectSkillDiscovery(store, "projects-memory", subdir, "repo");
      const repoDir = path.join(repo, ".pi", "skills");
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

  it("handler forwards the configured location", async () => {
    const { root, repo, name } = makeRepo();
    try {
      const store = makeStore();
      const handlers: Record<string, Function> = {};
      const pi = {
        on: (event: string, handler: Function) => {
          handlers[event] = handler;
        },
      } as any;

      registerProjectSkillDiscoveryHandler(pi, store, "projects-memory", "repo");
      const result = await handlers.resources_discover({ cwd: repo }, {});
      const repoDir = path.join(repo, ".pi", "skills");
      const homeDir = path.join(AGENT_ROOT, "projects-memory", name, "skills");

      assert.deepStrictEqual(result, { skillPaths: ["/tmp/global-skills", repoDir, homeDir] });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
