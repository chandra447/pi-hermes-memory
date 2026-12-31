#!/usr/bin/env node
// Measure extension load time through Pi's real jiti loader, each run in a fresh
// process. Usage: node scripts/benchmark-pi-loader.mjs <repoDir> [runs]
// Prints JSON: { repo, entry, runs, samples, loadMs: { median, min, max }, errors }.
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(import.meta.url);

function findPiPackage(repoDir) {
  let dir = repoDir;
  for (;;) {
    const candidate = join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
    if (existsSync(candidate)) return dirname(candidate);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`@earendil-works/pi-coding-agent not found in node_modules above ${repoDir}`);
}

function resolveLoader(repoDir) {
  const pkgDir = findPiPackage(repoDir);
  const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  const rel = typeof pkg.exports?.["."] === "object"
    ? (pkg.exports["."].import ?? pkg.main)
    : (pkg.exports?.["."] ?? pkg.main ?? "./dist/index.js");
  const pkgEntry = resolve(pkgDir, rel);
  const loader = join(dirname(pkgEntry), "core", "extensions", "loader.js");
  return { pkgEntry, loader };
}

async function runChild(repoDir) {
  const entry = join(repoDir, "src", "index.ts");
  const { loader } = resolveLoader(repoDir);
  const root = await mkdtemp(join(tmpdir(), "pi-hermes-loader-bench-"));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
    const { loadExtensions } = await import(pathToFileURL(loader).href);
    const started = performance.now();
    const loaded = await loadExtensions([entry], root);
    const ms = performance.now() - started;
    const errors = (loaded.errors ?? []).map((error) => String(error));
    process.stdout.write(`\n__BENCH_JSON__${JSON.stringify({ ms, errors })}__END__\n`);
    if (errors.length > 0) process.exitCode = 2;
  } catch (error) {
    process.stdout.write(`\n__BENCH_JSON__${JSON.stringify({ ms: null, errors: [String(error)] })}__END__\n`);
    process.exitCode = 2;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

if (process.env.BENCH_PI_LOADER_CHILD === "1") {
  await runChild(resolve(process.argv[2]));
} else {
  const repoDir = resolve(process.argv[2] ?? process.cwd());
  const runs = Math.max(1, Math.trunc(Number(process.argv[3] ?? 5)) || 5);
  try {
    resolveLoader(repoDir);
  } catch (error) {
    console.error(`Cannot resolve @earendil-works/pi-coding-agent from ${repoDir}: ${error.message}`);
    process.exit(1);
  }
  const samples = [];
  const errors = [];
  for (let i = 0; i < runs; i++) {
    let stdout;
    try {
      stdout = execFileSync(process.execPath, [self, repoDir], {
        cwd: repoDir,
        env: { ...process.env, BENCH_PI_LOADER_CHILD: "1" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 120_000,
      });
    } catch (error) {
      stdout = error.stdout?.toString?.() ?? "";
      if (!stdout.includes("__BENCH_JSON__")) {
        errors.push(String(error));
        continue;
      }
    }
    const match = /__BENCH_JSON__(.*?)__END__/s.exec(stdout);
    if (!match) {
      errors.push(`run ${i + 1}: no benchmark output`);
      continue;
    }
    const result = JSON.parse(match[1]);
    if (typeof result.ms === "number") samples.push(result.ms);
    for (const error of result.errors ?? []) errors.push(error);
  }
  const output = {
    repo: repoDir,
    entry: join(repoDir, "src", "index.ts"),
    runs: samples.length,
    samples: samples.map((ms) => Number(ms.toFixed(1))),
    loadMs: samples.length === 0
      ? null
      : {
          median: Number(median(samples).toFixed(1)),
          min: Number(Math.min(...samples).toFixed(1)),
          max: Number(Math.max(...samples).toFixed(1)),
        },
    errors,
  };
  console.log(JSON.stringify(output, null, 2));
  if (samples.length === 0 || errors.length > 0) process.exit(2);
}
