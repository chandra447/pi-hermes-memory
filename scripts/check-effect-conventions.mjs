#!/usr/bin/env node
// Enforce the Effect conventions in AGENTS.md that a type check cannot see.
// Each rule names the reason it exists; see AGENTS.md "Effect" for the full text.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const srcRoot = join(root, "src");

const rules = [
  {
    id: "barrel-import",
    pattern: /^\s*import\s+(?!type\b)[^;]*\bfrom\s+["']effect["']|\bimport\(\s*["']effect["']\s*\)|\brequire\(\s*["']effect["']\s*\)/,
    message: 'import Effect modules by subpath ("effect/Effect"), not "effect": the barrel adds ~90 ms to every Pi start',
  },
  {
    id: "heavy-module",
    pattern: /["']effect\/(Schema|Config|ConfigProvider)["']/,
    message: "effect/Schema and effect/Config cost 50-120 ms at load; use Data.TaggedError for errors and the existing config reader",
  },
  {
    id: "run-sync",
    pattern: /\brunSync(Exit)?(With)?\b/,
    message: "runSync throws at runtime once any async step appears below it; keep synchronous code plain TypeScript",
  },
  {
    id: "raw-run",
    pattern: /\bEffect\.run[A-Z]\w*|\.run(Promise|PromiseExit|Fork|Callback)(With)?\(|import\s*\{[^}]*\brun[A-Z]\w*[^}]*\}\s*from\s*["']effect\/Effect["']/,
    allow: ["src/effect/"],
    message: "run Effect programs at the Pi boundary through runAbortable (src/effect/boundary.ts) or the extension runtime",
  },
  {
    id: "runtime-construction",
    pattern: /\bManagedRuntime\.make\b|\bLayer\.(launch|build|buildWithScope)\b|from\s+["']effect\/ManagedRuntime["']/,
    allow: ["src/effect/"],
    message: "only src/effect/ builds layers and runtimes, so every resource has one owner that disposes it",
  },
  {
    id: "detached-fiber",
    pattern: /\bEffect\.forkDetach\b/,
    message: "detached fibers outlive shutdown; fork into a scope or the runtime's background task set",
  },
  {
    id: "unstable-api",
    pattern: /\b(withExecutionPlan|withErrorReporting|withSupervisor)\b/,
    message: "unstable/experimental Effect APIs may break in minor or patch releases",
  },
];

// Raw timers bypass Clock, so injected time seams and interruption stop working.
const timerRule = {
  id: "raw-timer",
  pattern: /(^|[^\w.])(globalThis\.)?(setTimeout|setInterval)\s*\(|from\s+["']node:timers(\/promises)?["']|\bDate\.now\(/,
  allow: ["src/effect/clock.ts"],
  message: "Effect code reads time through Clock (Clock.currentTimeMillis, Effect.sleep, Effect.timeout, Schedule); use withTimeSeams for injected timers",
};

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (/\.(m?ts|mjs)$/.test(entry.name)) yield full;
  }
}

const allowed = (rule, file) => (rule.allow ?? []).some((prefix) => file.startsWith(prefix));
const violations = [];

for (const full of walk(srcRoot)) {
  const file = relative(root, full).split(sep).join("/");
  const text = readFileSync(full, "utf8");
  const usesEffect = /from\s+["']effect\//.test(text);
  const active = usesEffect ? [...rules, timerRule] : rules;
  text.split("\n").forEach((line, index) => {
    if (/^\s*(\/\/|\*)/.test(line)) return;
    for (const rule of active) {
      if (rule.pattern.test(line) && !allowed(rule, file)) {
        violations.push(`${file}:${index + 1} [${rule.id}] ${rule.message}\n    ${line.trim()}`);
      }
    }
  });
}

if (violations.length > 0) {
  console.error("Effect convention violations (see AGENTS.md, section Effect):");
  for (const violation of violations) console.error(`  ${violation}`);
  process.exit(1);
}
