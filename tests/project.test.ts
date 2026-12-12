import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { detectProject, detectProjectSkills } from "../src/project.js";
import { AGENT_ROOT } from "../src/paths.js";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
}

/** Real repo with one commit plus a linked worktree, since #120 is entirely about worktree layout. */
function makeRepoWithWorktree(): { root: string; repo: string; worktree: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hermes-project-")));
  const repo = path.join(root, "my-project");
  fs.mkdirSync(path.join(repo, "packages", "api"), { recursive: true });
  git(root, "init", "-q", "-b", "main", "my-project");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");

  const worktree = path.join(root, "worktrees", "issue-123");
  git(repo, "worktree", "add", "-q", "-b", "issue-123", worktree);

  return { root, repo, worktree };
}

describe("project detection", () => {
  it("detectProject returns null outside a project", () => {
    const result = detectProject("projects-memory", os.homedir());
    assert.deepStrictEqual(result, { name: null, memoryDir: null });
  });

  it("detectProject resolves the project memory directory from cwd", () => {
    const cwd = "/tmp/demo-repo";
    const result = detectProject("projects-memory", cwd);

    assert.strictEqual(result.name, "demo-repo");
    assert.strictEqual(
      result.memoryDir,
      path.join(AGENT_ROOT, "projects-memory", "demo-repo"),
    );
  });

  it("detectProjectSkills appends the skills directory for dynamic discovery", () => {
    const cwd = "/tmp/demo-repo";
    const result = detectProjectSkills("projects-memory", cwd);

    assert.strictEqual(result.name, "demo-repo");
    assert.strictEqual(
      result.skillsDir,
      path.join(AGENT_ROOT, "projects-memory", "demo-repo", "skills"),
    );
  });
});

describe("git worktree project identity (#120)", () => {
  it("gives a linked worktree the same project identity as its main checkout", () => {
    const { root, repo, worktree } = makeRepoWithWorktree();
    try {
      assert.strictEqual(detectProject("projects-memory", repo).name, "my-project");
      assert.strictEqual(detectProject("projects-memory", worktree).name, "my-project");
      assert.strictEqual(
        detectProject("projects-memory", worktree).memoryDir,
        detectProject("projects-memory", repo).memoryDir,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("scopes a subdirectory of the repository to the repository", () => {
    const { root, repo } = makeRepoWithWorktree();
    try {
      assert.strictEqual(
        detectProject("projects-memory", path.join(repo, "packages", "api")).name,
        "my-project",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps using an existing cwd-basename store instead of orphaning it", () => {
    const { root, repo } = makeRepoWithWorktree();
    const legacy = path.join(AGENT_ROOT, "projects-memory", "api");
    const legacyPreexisting = fs.existsSync(legacy);
    try {
      fs.mkdirSync(legacy, { recursive: true });
      assert.strictEqual(
        detectProject("projects-memory", path.join(repo, "packages", "api")).name,
        "api",
      );
    } finally {
      if (!legacyPreexisting) fs.rmSync(legacy, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to the directory basename outside a repository", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hermes-nogit-")));
    try {
      assert.strictEqual(detectProject("projects-memory", dir).name, path.basename(dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("repo skills directory (projectSkillsLocation)", () => {
  it("resolves <worktreeTop>/.agents/skills from the repo root and its subdirectories", () => {
    const { root, repo } = makeRepoWithWorktree();
    try {
      const expected = path.join(repo, ".agents", "skills");
      assert.strictEqual(detectProjectSkills("projects-memory", repo).repoSkillsDir, expected);
      assert.strictEqual(
        detectProjectSkills("projects-memory", path.join(repo, "packages", "api")).repoSkillsDir,
        expected,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("anchors a linked worktree on its own top folder, not the main checkout", () => {
    const { root, repo, worktree } = makeRepoWithWorktree();
    try {
      // Writing into the main checkout from a linked worktree would commit one
      // branch's skills onto another; the worktree's own `.agents/skills` is the
      // root that belongs to the checkout the user is in.
      assert.strictEqual(
        detectProjectSkills("projects-memory", worktree).repoSkillsDir,
        path.join(worktree, ".agents", "skills"),
      );
      assert.notStrictEqual(
        detectProjectSkills("projects-memory", worktree).repoSkillsDir,
        path.join(repo, ".agents", "skills"),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("anchors a bare-repo worktree on the worktree, never on the bare repo", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hermes-bare-")));
    const worktree = path.join(root, "wt");
    try {
      const seed = path.join(root, "seed");
      fs.mkdirSync(seed, { recursive: true });
      git(root, "init", "-q", "-b", "main", "seed");
      fs.writeFileSync(path.join(seed, "README.md"), "x\n");
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "init");
      const bare = path.join(root, "bare.git");
      git(root, "clone", "-q", "--bare", "seed", "bare.git");
      git(root, "--git-dir", bare, "worktree", "add", "-q", worktree, "main");

      // A bare repo has no working tree of its own: writing under it would put
      // skills inside the git directory, invisible to every checkout.
      assert.strictEqual(
        detectProjectSkills("projects-memory", worktree).repoSkillsDir,
        path.join(worktree, ".agents", "skills"),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores a crafted gitdir pointer instead of writing into the repo it names", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hermes-crafted-")));
    try {
      const other = path.join(root, "other-repo");
      fs.mkdirSync(path.join(other, ".git", "worktrees", "fake"), { recursive: true });
      const crafted = path.join(root, "crafted");
      fs.mkdirSync(crafted, { recursive: true });
      fs.writeFileSync(
        path.join(crafted, ".git"),
        `gitdir: ../other-repo/.git/worktrees/fake\n`,
        "utf-8",
      );

      // Following the pointer would redirect this checkout's writes into
      // another repository entirely.
      assert.strictEqual(
        detectProjectSkills("projects-memory", crafted).repoSkillsDir,
        path.join(crafted, ".agents", "skills"),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns null outside a repository", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hermes-nogit-skills-")));
    try {
      assert.strictEqual(detectProjectSkills("projects-memory", dir).repoSkillsDir, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null for the home directory", () => {
    assert.strictEqual(detectProjectSkills("projects-memory", os.homedir()).repoSkillsDir, null);
  });
});
