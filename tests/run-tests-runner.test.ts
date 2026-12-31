import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = path.join("scripts", "run-tests.mjs");
const FAKE_TSX = path.join("node_modules", "tsx", "dist", "cli.mjs");

interface RunnerResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface RunOptions {
  interrupt?: NodeJS.Signals | NodeJS.Signals[];
  args?: string[];
}

/**
 * Copy the runner into a fixture root with a fake tsx CLI. The runner resolves
 * tsx relative to its own root, so the fixture's stub is what actually runs —
 * no real tests are executed and no network/npx shim is involved.
 */
async function createRunnerFixture(
  fakeTsxBody: string,
  testFileNames: string[] = ["sample.test.ts"],
): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-run-tests-"));
  await fs.mkdir(path.join(root, "scripts"), { recursive: true });
  await fs.copyFile(path.join(REPO_ROOT, RUNNER), path.join(root, RUNNER));
  await fs.mkdir(path.join(root, "tests"));
  for (const name of testFileNames) {
    await fs.writeFile(path.join(root, "tests", name), "// executed by the fake tsx\n");
  }
  await fs.mkdir(path.dirname(path.join(root, FAKE_TSX)), { recursive: true });
  await fs.writeFile(path.join(root, FAKE_TSX), fakeTsxBody);
  return root;
}

function runRunner(root: string, env: Record<string, string>, options: RunOptions = {}): Promise<RunnerResult> {
  const { promise, resolve, reject } = Promise.withResolvers<RunnerResult>();
  const child = spawn(process.execPath, [RUNNER, ...(options.args ?? [])], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let pendingInterrupts = options.interrupt;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    if (pendingInterrupts && stdout.includes("test grandchild ready")) {
      const signals = Array.isArray(pendingInterrupts) ? pendingInterrupts : [pendingInterrupts];
      pendingInterrupts = undefined;
      for (const signal of signals) child.kill(signal);
    }
  });
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  child.once("error", reject);
  child.once("close", (code) => resolve({ code, stdout, stderr }));
  return promise;
}

function testHeaders(stdout: string): string[] {
  return [...stdout.matchAll(/--- (tests[\\/][^ ]+\.test\.ts) ---/g)]
    .map((match) => match[1].replaceAll("\\", "/"));
}

function isolationFakeTsx(status: number): string {
  return [
    `import * as fs from "node:fs";`,
    `import * as path from "node:path";`,
    `const home = process.env.HOME;`,
    `const agentDir = home ? path.join(home, ".pi", "agent") : "";`,
    `const sessionDir = agentDir ? path.join(agentDir, "sessions") : "";`,
    `const ok = Boolean(home)`,
    `  && home !== process.cwd()`,
    `  && process.env.USERPROFILE === home`,
    `  && process.env.PI_CODING_AGENT_DIR === agentDir`,
    `  && process.env.PI_CODING_AGENT_SESSION_DIR === sessionDir;`,
    `if (!ok) process.exit(99);`,
    `fs.appendFileSync("homes", home + "\\n");`,
    `fs.mkdirSync(sessionDir, { recursive: true });`,
    `fs.writeFileSync(path.join(agentDir, "MEMORY.md"), "memory\\n");`,
    `process.exit(${status});`,
  ].join("\n");
}

describe("scripts/run-tests.mjs", () => {
  it("runs every test file and reports success", async () => {
    const root = await createRunnerFixture("process.exit(0);\n");
    try {
      const result = await runRunner(root, { TEST_TIMEOUT: "0" });
      assert.equal(result.code, 0);
      assert.match(result.stdout, /--- tests[\\/]sample\.test\.ts ---/);
      assert.match(result.stdout, /All 1 test files passed/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports a failing file and exits non-zero", async () => {
    const root = await createRunnerFixture("process.exit(3);\n");
    try {
      const result = await runRunner(root, { TEST_TIMEOUT: "0" });
      assert.equal(result.code, 1);
      assert.match(result.stdout, /FAILED \(exit 3\): tests[\\/]sample\.test\.ts/);
      assert.match(result.stderr, /1 of 1 test files failed/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("runs every file after a failure instead of stopping at the first", async () => {
    const fakeTsx = [
      `const file = process.argv[process.argv.length - 1] ?? "";`,
      `process.exit(file.endsWith("fail.test.ts") ? 4 : 0);`,
    ].join("\n");
    const root = await createRunnerFixture(fakeTsx, ["a.test.ts", "fail.test.ts", "z.test.ts"]);
    try {
      const result = await runRunner(root, { TEST_TIMEOUT: "0" });
      assert.equal(result.code, 1);
      assert.deepEqual(testHeaders(result.stdout), [
        "tests/a.test.ts",
        "tests/fail.test.ts",
        "tests/z.test.ts",
      ]);
      assert.match(result.stdout, /FAILED \(exit 4\): tests[\\/]fail\.test\.ts/);
      assert.match(result.stderr, /1 of 3 test files failed/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  for (const status of [0, 1]) {
    it(`isolates inherited storage per file and cleans up after exit ${status}`, async () => {
      const root = await createRunnerFixture(isolationFakeTsx(status), ["sample.test.ts", "other.test.ts"]);
      try {
        const result = await runRunner(root, {
          TEST_TIMEOUT: "0",
          HOME: root,
          USERPROFILE: root,
          PI_CODING_AGENT_DIR: root,
          PI_CODING_AGENT_SESSION_DIR: root,
        });
        assert.equal(result.code, status, result.stderr);
        const homes = (await fs.readFile(path.join(root, "homes"), "utf8")).trim().split("\n");
        assert.equal(homes.length, 2);
        assert.equal(new Set(homes).size, 2);
        for (const home of homes) {
          assert.notEqual(path.resolve(home), path.resolve(root));
          await assert.rejects(fs.stat(home), { code: "ENOENT" });
        }
        await assert.rejects(fs.stat(path.join(root, "MEMORY.md")), { code: "ENOENT" });
        await assert.rejects(fs.stat(path.join(root, ".pi")), { code: "ENOENT" });
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }

  it("accepts TEST_TIMEOUT=0 and preserves the no-timeout fallback", async () => {
    const root = await createRunnerFixture("process.exit(0);\n");
    try {
      const result = await runRunner(root, { TEST_TIMEOUT: "0" });
      assert.equal(result.code, 0);
      assert.match(result.stdout, /All 1 test files passed/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("kills the whole test tree at TEST_TIMEOUT, not just the tsx CLI", async () => {
    // The runner spawns the tsx CLI, which spawns the real test process — on
    // POSIX that is a process group. Killing only the CLI leaves the descendant
    // running, so the fixture's grandchild is what proves the tree died.
    const marker = path.join(os.tmpdir(), `pi-run-tests-late-${process.pid}-${Date.now()}.txt`);
    const fakeTsx = [
      `import { spawn } from "node:child_process";`,
      `spawn(process.execPath, ["-e", ${JSON.stringify(
        `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "late"), 2500)`,
      )}], { stdio: "ignore" });`,
      `setTimeout(() => process.exit(0), 60_000);`,
    ].join("\n");
    const root = await createRunnerFixture(fakeTsx);
    try {
      const result = await runRunner(root, { TEST_TIMEOUT: "1" });
      assert.equal(result.code, 1);
      assert.match(result.stdout, /TIMEOUT \(>1s\): tests[\\/]sample\.test\.ts/);

      // The grandchild would write at 2.5s; give it that long to prove it did not.
      // Real-time wait is the assertion: the fake test runs in another OS process.
      await delay(3_000);
      assert.equal(await fs.readFile(marker, "utf8").catch(() => null), null);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(marker, { force: true });
    }
  });

  for (const [signal, exitCode] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    it(`kills the active test tree when interrupted by ${signal}`, {
      // Node cannot send a Windows console Ctrl+C event with child.kill().
      skip: process.platform === "win32",
    }, async () => {
      const fakeTsx = [
        `import * as fs from "node:fs";`,
        `import { spawn } from "node:child_process";`,
        `fs.writeFileSync("active-home", process.env.HOME ?? "");`,
        `spawn(process.execPath, ["-e", ${JSON.stringify([
          `console.log("test grandchild ready");`,
          `setTimeout(() => require("node:fs").writeFileSync("grandchild-finished.txt", "late"), 1000);`,
        ].join("\n"))}], { stdio: "inherit" });`,
      ].join("\n");
      const root = await createRunnerFixture(fakeTsx, ["active.test.ts", "later.test.ts"]);
      try {
        // The grandchild inherits the output pipe. If orphaned, it will write
        // its marker before that pipe closes and runRunner can resolve.
        const result = await runRunner(root, { TEST_TIMEOUT: "0" }, { interrupt: signal });
        assert.match(result.stdout, /test grandchild ready/);
        assert.equal(await fs.readFile(path.join(root, "grandchild-finished.txt"), "utf8").catch(() => null), null);
        assert.equal(result.code, exitCode);
        assert.doesNotMatch(result.stdout, /later\.test\.ts|test files passed/);
        const activeHome = await fs.readFile(path.join(root, "active-home"), "utf8");
        assert.notEqual(path.resolve(activeHome), path.resolve(root));
        await assert.rejects(fs.stat(activeHome), { code: "ENOENT" });
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }

  it("forces exit on a second Ctrl-C and stops scheduling files", {
    skip: process.platform === "win32",
  }, async () => {
    const fakeTsx = [
      `import { spawn } from "node:child_process";`,
      `spawn(process.execPath, ["-e", ${JSON.stringify([
        `console.log("test grandchild ready");`,
        `setTimeout(() => require("node:fs").writeFileSync("grandchild-finished.txt", "late"), 1000);`,
      ].join("\n"))}], { stdio: "inherit" });`,
    ].join("\n");
    const root = await createRunnerFixture(fakeTsx, ["active.test.ts", "later.test.ts"]);
    try {
      const result = await runRunner(root, { TEST_TIMEOUT: "0" }, { interrupt: ["SIGINT", "SIGINT"] });
      assert.match(result.stdout, /test grandchild ready/);
      assert.equal(await fs.readFile(path.join(root, "grandchild-finished.txt"), "utf8").catch(() => null), null);
      assert.equal(result.code, 130);
      assert.doesNotMatch(result.stdout, /later\.test\.ts|test files passed/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("runs only explicitly requested paths in the given order", async () => {
    const root = await createRunnerFixture("process.exit(0);\n", ["a.test.ts", "b.test.ts", "c.test.ts"]);
    try {
      const result = await runRunner(root, { TEST_TIMEOUT: "0" }, {
        args: ["tests/b.test.ts", "tests/c.test.ts"],
      });
      assert.equal(result.code, 0);
      assert.deepEqual(testHeaders(result.stdout), ["tests/b.test.ts", "tests/c.test.ts"]);
      assert.doesNotMatch(result.stdout, /a\.test\.ts/);
      assert.match(result.stdout, /All 2 test files passed/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("defaults a blank TEST_TIMEOUT to 120s and accepts fractional seconds", async () => {
    const root = await createRunnerFixture("process.exit(0);\n");
    try {
      const blank = await runRunner(root, { TEST_TIMEOUT: "" });
      assert.equal(blank.code, 0);
      assert.match(blank.stdout, /All 1 test files passed/);

      const fractional = await runRunner(root, { TEST_TIMEOUT: "0.5" });
      assert.equal(fractional.code, 0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("runs test files in sorted order regardless of directory order", async () => {
    const root = await createRunnerFixture("process.exit(0);\n", ["b.test.ts", "a.test.ts"]);
    try {
      const result = await runRunner(root, { TEST_TIMEOUT: "0" });
      assert.equal(result.code, 0);
      assert.deepEqual(testHeaders(result.stdout), ["tests/a.test.ts", "tests/b.test.ts"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid, negative, and above-maximum timeout values before running tests", async () => {
    const root = await createRunnerFixture([
      `import * as fs from "node:fs";`,
      `fs.writeFileSync("ran", "yes");`,
      `process.exit(0);`,
    ].join("\n"));
    try {
      for (const value of ["-1", "not-a-number", "2147483.648", "9999999999"]) {
        const result = await runRunner(root, { TEST_TIMEOUT: value });
        assert.equal(result.code, 2);
        assert.match(result.stderr, new RegExp(`Invalid TEST_TIMEOUT: ${value}`));
      }
      assert.equal(await fs.readFile(path.join(root, "ran"), "utf8").catch(() => null), null);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  for (const [label, missing] of [
    ["tests directory", "tests"],
    ["tsx CLI", FAKE_TSX],
  ] as const) {
    it(`fails fast with exit 2 when the ${label} is missing`, async () => {
      const root = await createRunnerFixture("process.exit(0);\n");
      try {
        await fs.rm(path.join(root, missing), { recursive: true, force: true });
        const result = await runRunner(root, { TEST_TIMEOUT: "0" });
        assert.equal(result.code, 2);
        assert.match(result.stderr, new RegExp(`missing ${label} at`));
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }
});
