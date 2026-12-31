#!/usr/bin/env node
/**
 * Cross-platform test runner.
 *
 * Replaces `tests/run-all.sh`. `npm test` shells out to `cmd.exe` on Windows,
 * which cannot execute a `.sh` file at all (`'tests' is not recognized`), so the
 * shell runner made the suite unrunnable for Windows contributors even though
 * the extension itself supports Windows.
 *
 * One process per test file, same as the shell runner: `node:test` hangs when
 * many files share a single process.
 */
import { spawn } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TESTS_DIR = join(root, "tests");
// Spawn the tsx CLI through node directly: Windows refuses to spawn .cmd shims
// without `shell: true` (EINVAL), and shell mode would reintroduce quoting bugs.
const TSX_CLI = join(root, "node_modules", "tsx", "dist", "cli.mjs");
const DEFAULT_TIMEOUT_SECONDS = "120";
// setTimeout overflows above this and fires immediately. A timeout past it is
// almost certainly a typo (e.g. milliseconds passed as seconds), not a request
// to wait 25+ days.
const MAX_TIMER_MS = 2 ** 31 - 1;

const requestedTimeout = (process.env.TEST_TIMEOUT ?? "").trim();
const timeoutSeconds = requestedTimeout === "" ? DEFAULT_TIMEOUT_SECONDS : requestedTimeout;
// Same grammar as the shell runner it replaces: whole or fractional seconds.
if (!/^[0-9]+([.][0-9]+)?$/.test(timeoutSeconds)) {
  console.error(`Invalid TEST_TIMEOUT: ${process.env.TEST_TIMEOUT} (expected a non-negative number of seconds)`);
  process.exit(2);
}
const TIMEOUT_MS = Number(timeoutSeconds) * 1000;
if (!Number.isFinite(TIMEOUT_MS) || TIMEOUT_MS > MAX_TIMER_MS) {
  console.error(`Invalid TEST_TIMEOUT: ${process.env.TEST_TIMEOUT} (must be at most ${MAX_TIMER_MS / 1000} seconds)`);
  process.exit(2);
}

for (const [label, target] of [
  ["tests directory", TESTS_DIR],
  ["tsx CLI", TSX_CLI],
]) {
  if (existsSync(target)) continue;
  console.error(`Cannot run the suite: missing ${label} at ${target}. Run \`npm install\` first.`);
  process.exit(2);
}

// Keep child processes on the same Node install after replacing HOME.
const baseEnv = { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}` };
const sandbox = mkdtempSync(join(tmpdir(), "pi-hermes-tests-"));
let cleanedUp = false;

function cleanupSandbox() {
  if (cleanedUp) return;
  cleanedUp = true;
  try {
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 2 });
  } catch {
    // A cleanup failure must not hide the test result or mask the exit code.
  }
}

/**
 * Kill the child and anything it spawned.
 *
 * On POSIX the child is the tsx CLI, and the real `node --test` process (plus
 * its isolation worker) are its descendants, so signalling the child alone
 * leaves the test running: the whole process group the detached spawn created
 * has to be signalled, which is what `timeout --kill-after` used to do. Windows
 * has no process groups; `taskkill /T` walks the tree instead.
 */
function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    let fellBack = false;
    const fallback = () => {
      if (fellBack || child.exitCode !== null || child.signalCode !== null) return;
      fellBack = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // The child already exited between the check and the signal.
      }
    };
    let taskkill;
    try {
      taskkill = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      fallback();
      return;
    }
    // A missing or failing taskkill must still stop the direct child, and its
    // 'error' event must never become an uncaught exception in the runner.
    taskkill.once("error", fallback);
    taskkill.once("exit", (code) => {
      if (code !== 0) fallback();
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process already exited between the check and the signal.
    }
  }
}

let activeTest;
let interruption;

function exitCodeForSignal(signal) {
  switch (signal) {
    case "SIGINT":
      return 130;
    case "SIGTERM":
      return 143;
    case "SIGHUP":
      return 129;
    default:
      return 1;
  }
}

function interrupt(signal) {
  if (interruption) {
    // A second Ctrl-C/Ctrl-\ forces exit even if the active tree or cleanup is
    // wedged, instead of being swallowed by the guard below.
    if (activeTest) killTree(activeTest);
    cleanupSandbox();
    process.exit(exitCodeForSignal(signal));
  }
  interruption = signal;
  if (activeTest) killTree(activeTest);
}

process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
process.on("SIGHUP", interrupt);

function runTestFile(file, env) {
  const { promise, resolve } = Promise.withResolvers();
  const child = spawn(process.execPath, [TSX_CLI, "--test", file], {
    cwd: root,
    env,
    stdio: "inherit",
    // Detach on POSIX so timeout and interruption can signal the whole tree.
    detached: process.platform !== "win32",
  });
  activeTest = child;
  let timedOut = false;
  let finished = false;
  const timer = TIMEOUT_MS > 0
    ? setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, TIMEOUT_MS)
    : null;
  const finish = (code, errorMessage) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (activeTest === child) activeTest = undefined;
    if (errorMessage) console.error(errorMessage);
    resolve({ code, timedOut });
  };
  child.on("error", (error) => {
    finish(1, `Failed to start test runner for ${file}: ${error.message}`);
  });
  child.on("exit", (code) => finish(code ?? 1));
  return promise;
}

const requestedFiles = process.argv.slice(2);
const tests = requestedFiles.length > 0
  ? requestedFiles.map((file) => resolve(process.cwd(), file))
  : globSync("tests/**/*.test.ts", { cwd: root }).sort().map(file => join(root, file));
const failures = [];
let passed = 0;
let fileIndex = 0;

try {
  for (const file of tests) {
    if (interruption) break;
    const label = relative(root, file).replaceAll("\\", "/");
    console.log(`--- ${label} ---`);
    // Fresh home per file, including child processes and legacy ~/.pi paths.
    const home = join(sandbox, String(fileIndex++));
    mkdirSync(home, { recursive: true });
    const overrides = {
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
      PI_CODING_AGENT_SESSION_DIR: join(home, ".pi", "agent", "sessions"),
    };
    const env = { ...baseEnv };
    if (process.platform === "win32") {
      // Windows environment names are case-insensitive; drop inherited casing
      // variants (e.g. UserProfile) so the overrides are unambiguous.
      const names = new Set(Object.keys(overrides));
      for (const key of Object.keys(env)) {
        if (names.has(key.toUpperCase())) delete env[key];
      }
    }
    Object.assign(env, overrides);
    const { code, timedOut } = await runTestFile(file, env);
    if (interruption) break;
    if (code === 0) {
      passed++;
      continue;
    }
    failures.push(label);
    console.log(timedOut
      ? `TIMEOUT (>${TIMEOUT_MS / 1000}s): ${label}`
      : `FAILED (exit ${code}): ${label}`);
  }
} finally {
  cleanupSandbox();
}

if (interruption) {
  console.error(`Test run cancelled (${interruption}).`);
  process.exitCode = exitCodeForSignal(interruption);
} else if (failures.length > 0) {
  console.error(`\n${failures.length} of ${tests.length} test files failed:`);
  for (const label of failures) console.error(`  - ${label}`);
  process.exitCode = 1;
} else {
  console.log(`\nAll ${passed} test files passed`);
}
