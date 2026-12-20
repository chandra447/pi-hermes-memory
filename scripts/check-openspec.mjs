#!/usr/bin/env node
/**
 * Spec gates that `openspec validate` does not enforce. No dependencies.
 *
 *   node scripts/check-openspec.mjs [--json] [--base <ref>] [--root <dir>] [--no-openspec]
 *
 * SPEC-000  `openspec validate --all --strict` reports an invalid item
 * SPEC-001  an active change has proposal.md and `x-tier: mini|full` in .openspec.yaml
 * SPEC-002  `skip_specs: true` has a non-empty `x-skip-reason`
 * SPEC-004  scenario names are unique within a spec file
 * SPEC-005  every src/ file maps to exactly one capability in openspec/code-map.yaml
 * SPEC-006  backticked literals in requirement text still occur in src/. Spans with a <placeholder>
 *           or "..." are templates and are skipped. Other misses are listed in
 *           openspec/literal-allowlist.txt as "capability: literal".
 * SPEC-007  validate output has no issue starting "Archive would refuse"
 *
 * With `--base <ref>` it also reports which capabilities `git diff <ref>...HEAD` touches.
 * `--no-openspec` skips SPEC-000 and SPEC-007, which download and run the OpenSpec CLI.
 * Environment: OPENSPEC_VERSION (default 2.4.1).
 * Exit code 1 when any finding has level "error". `--json` prints [{ruleId, level, path?, message}].
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const OPENSPEC_VERSION = process.env.OPENSPEC_VERSION || "2.4.1";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith("--")) {
    console.error(`${name} needs a value`);
    process.exit(2);
  }
  return value;
};

const root = resolve(option("--root") ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
const asJson = flag("--json");
const base = option("--base");

/** @type {{ruleId: string, level: "error"|"warn"|"info", path?: string, message: string}[]} */
const findings = [];
const add = (ruleId, level, message, path) => findings.push({ ruleId, level, ...(path ? { path } : {}), message });

const read = (rel) => readFileSync(join(root, rel), "utf8");

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    // Open files unlinked on NFS may remain visible until their last reader exits.
    if (/^\.nfs[0-9a-f.]+$/i.test(entry.name)) continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/** Top-level `key: value` pairs. Handles quotes, trailing comments and `|` / `>` blocks. */
function parseFlatYaml(text) {
  const out = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let value = m[2].replace(/\s+#.*$/, "").trim();
    if (value === "|" || value === ">" || value === "|-" || value === ">-") {
      const block = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) block.push(lines[++i].trim());
      value = block.join(" ");
    }
    out[m[1]] = value.replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/** Parses `capability:` followed by `  - path` lines. Comments and blank lines are ignored. */
function parseCodeMap(text) {
  const map = new Map();
  let current = null;
  for (const [n, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.replace(/^\s*#.*$/, "").replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const key = /^([A-Za-z0-9_-]+):\s*$/.exec(line);
    const item = /^\s+-\s+(.+?)\s*$/.exec(line);
    if (key) {
      if (map.has(key[1])) add("SPEC-005", "error", `capability "${key[1]}" appears twice (line ${n + 1})`, "openspec/code-map.yaml");
      current = map.get(key[1]) ?? [];
      map.set(key[1], current);
    } else if (item && current) {
      current.push(item[1].replace(/^(["'])(.*)\1$/, "$2"));
    } else {
      add("SPEC-005", "error", `cannot parse line ${n + 1}: ${raw.trim()}`, "openspec/code-map.yaml");
    }
  }
  return map;
}

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const dirs = (rel) =>
  existsSync(join(root, rel))
    ? readdirSync(join(root, rel), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
    : [];

// ---- SPEC-001, SPEC-002: active changes ------------------------------------------------------
const changes = dirs("openspec/changes").filter((name) => name !== "archive");
for (const name of changes) {
  const dir = `openspec/changes/${name}`;
  if (!existsSync(join(root, dir, "proposal.md"))) {
    add("SPEC-001", "error", "change has no proposal.md", dir);
  }
  const metaPath = `${dir}/.openspec.yaml`;
  const meta = existsSync(join(root, metaPath)) ? parseFlatYaml(read(metaPath)) : {};
  if (!existsSync(join(root, metaPath))) {
    add("SPEC-001", "error", "change has no .openspec.yaml", dir);
  } else if (!["mini", "full"].includes(meta["x-tier"])) {
    add("SPEC-001", "error", `x-tier must be "mini" or "full" (found ${meta["x-tier"] ? `"${meta["x-tier"]}"` : "none"})`, metaPath);
  }
  if (meta.skip_specs === "true" && !meta["x-skip-reason"]) {
    add("SPEC-002", "error", "skip_specs: true needs a non-empty x-skip-reason", metaPath);
  }
}

// ---- SPEC-004: unique scenario names ---------------------------------------------------------
const specNames = dirs("openspec/specs");
const specFiles = [
  ...specNames.map((n) => `openspec/specs/${n}/spec.md`),
  ...changes.flatMap((c) => dirs(`openspec/changes/${c}/specs`).map((n) => `openspec/changes/${c}/specs/${n}/spec.md`)),
].filter((f) => existsSync(join(root, f)));

for (const file of specFiles) {
  const seen = new Map();
  for (const [n, line] of read(file).split(/\r?\n/).entries()) {
    const m = /^#{4}\s+Scenario:\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    if (seen.has(m[1])) add("SPEC-004", "error", `duplicate scenario "${m[1]}" (first on line ${seen.get(m[1])}, again on line ${n + 1})`, file);
    else seen.set(m[1], n + 1);
  }
}

// ---- SPEC-005: code map ----------------------------------------------------------------------
const mapPath = "openspec/code-map.yaml";
if (!existsSync(join(root, mapPath))) {
  add("SPEC-005", "error", "openspec/code-map.yaml is missing", mapPath);
}
const codeMap = existsSync(join(root, mapPath)) ? parseCodeMap(read(mapPath)) : new Map();
const patterns = [];
for (const [capability, entries] of codeMap) {
  if (!specNames.includes(capability)) add("SPEC-005", "error", `"${capability}" has no spec under openspec/specs/`, mapPath);
  for (const entry of entries) patterns.push({ capability, entry, re: globToRegExp(entry), hits: 0 });
}
const srcFiles = existsSync(join(root, "src")) ? walk("src").sort() : [];
for (const file of srcFiles) {
  const matches = patterns.filter((p) => p.re.test(file));
  for (const m of matches) m.hits++;
  if (matches.length === 0) add("SPEC-005", "error", "file is not mapped to a capability", file);
  else if (matches.length > 1) {
    add("SPEC-005", "error", `file is mapped ${matches.length} times: ${matches.map((m) => `${m.capability} (${m.entry})`).join(", ")}`, file);
  }
}
for (const p of patterns) {
  if (p.hits === 0) add("SPEC-005", "error", `entry "${p.entry}" under ${p.capability} matches no file`, mapPath);
}
for (const capability of specNames) {
  if (!codeMap.has(capability)) add("SPEC-005", "warn", `capability "${capability}" has no source files in the code map`, mapPath);
}

if (base) {
  const diff = spawnSync("git", ["diff", "--name-only", `${base}...HEAD`], { cwd: root, encoding: "utf8" });
  if (diff.status !== 0) {
    add("SPEC-005", "error", `git diff ${base}...HEAD failed: ${diff.stderr.trim()}`);
  } else {
    const changed = diff.stdout.split("\n").filter(Boolean);
    const touched = new Map();
    for (const file of changed.filter((f) => f.startsWith("src/"))) {
      const caps = patterns.filter((p) => p.re.test(file)).map((p) => p.capability);
      for (const cap of caps.length ? caps : ["(unmapped)"]) touched.set(cap, [...(touched.get(cap) ?? []), file]);
    }
    const specsChanged = new Set(changed.map((f) => /^openspec\/specs\/([^/]+)\//.exec(f)?.[1]).filter(Boolean));
    const deltaFolders = [...new Set(changed.map((f) => /^openspec\/changes\/(?!archive\/)([^/]+)\//.exec(f)?.[1]).filter(Boolean))];
    if (touched.size === 0) add("SPEC-005", "info", `no src/ files changed against ${base}`);
    for (const [cap, files] of touched) {
      const spec = specsChanged.has(cap) ? "spec edited" : "spec not edited";
      add("SPEC-005", "info", `touches ${cap}: ${files.length} file(s), ${spec}`, `openspec/specs/${cap}/spec.md`);
    }
    add("SPEC-005", "info", `change folders in diff: ${deltaFolders.length ? deltaFolders.join(", ") : "none"}`);
  }
}

// ---- SPEC-006: spec literals still occur in src ----------------------------------------------
const allowPath = "openspec/literal-allowlist.txt";
const allowed = new Set();
if (existsSync(join(root, allowPath))) {
  for (const line of read(allowPath).split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue;
    allowed.add(line.trim());
  }
}
const srcText = srcFiles.map((f) => read(f)).join("\n");
const usedAllow = new Set();
for (const capability of specNames) {
  const file = `openspec/specs/${capability}/spec.md`;
  if (!existsSync(join(root, file))) continue;
  const bodies = [];
  let body = null;
  for (const line of read(file).split(/\r?\n/)) {
    if (/^###\s+Requirement:/.test(line)) body = [line];
    else if (/^#{1,4}\s/.test(line)) {
      if (body) bodies.push(body.join("\n"));
      body = null;
    } else if (body) body.push(line);
  }
  if (body) bodies.push(body.join("\n"));
  const literals = new Set();
  for (const text of bodies) {
    for (const m of text.matchAll(/`([^`\n]+)`/g)) {
      if (!/<[^<>]+>|\.\.\./.test(m[1])) literals.add(m[1]);
    }
  }
  for (const literal of literals) {
    const key = `${capability}: ${literal.trim()}`;
    if (allowed.has(key)) usedAllow.add(key);
    if (srcText.includes(literal)) continue;
    if (allowed.has(key)) continue;
    add("SPEC-006", "error", `literal \`${literal}\` is quoted by a requirement but no longer occurs in src/. Update the spec through a change, or add "${key}" to ${allowPath} if it is prose.`, file);
  }
}
for (const key of allowed) {
  if (usedAllow.has(key)) continue;
  add("SPEC-006", "warn", `allowlist entry is unused or now found in src/: ${key}`, allowPath);
}

// ---- SPEC-000, SPEC-007: openspec validate ---------------------------------------------------
if (!flag("--no-openspec")) {
  const run = spawnSync(
    "npx",
    ["--yes", `@fission-ai/openspec@${OPENSPEC_VERSION}`, "validate", "--all", "--strict", "--json", "--no-interactive"],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      shell: process.platform === "win32",
      env: { ...process.env, OPENSPEC_TELEMETRY: "0", OPENSPEC_NO_UPDATE_CHECK: "1" },
    },
  );
  let report = null;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    add("SPEC-000", "error", `openspec validate printed no JSON (exit ${run.status}): ${(run.stderr || run.stdout || "").trim().slice(0, 300)}`);
  }
  for (const item of report?.items ?? []) {
    const where = item.type === "spec" ? `openspec/specs/${item.id}/spec.md` : `openspec/changes/${item.id}`;
    for (const issue of item.issues ?? []) {
      if (typeof issue.message === "string" && issue.message.startsWith("Archive would refuse")) {
        add("SPEC-007", "error", issue.message, where);
      } else if (issue.level === "ERROR" || issue.level === "WARNING") {
        add("SPEC-000", "error", `${issue.level} ${issue.path ? `${issue.path}: ` : ""}${issue.message}`, where);
      }
    }
    if (item.valid === false && !(item.issues ?? []).length) add("SPEC-000", "error", "item is invalid", where);
  }
}

// ---- report ----------------------------------------------------------------------------------
const failed = findings.some((f) => f.level === "error");
if (asJson) {
  console.log(JSON.stringify(findings, null, 2));
} else {
  for (const f of findings) {
    console.log(`${f.level.toUpperCase().padEnd(5)} ${f.ruleId}${f.path ? ` ${f.path}` : ""}: ${f.message}`);
  }
  const errors = findings.filter((f) => f.level === "error").length;
  console.log(failed ? `\ncheck:spec failed with ${errors} error(s).` : "check:spec passed.");
}
process.exit(failed ? 1 : 0);
