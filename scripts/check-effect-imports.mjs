#!/usr/bin/env node
// Enforce the Effect import convention in src/: subpath imports only.
// The "effect" barrel costs ~90 ms to load under jiti on every Pi start;
// subpaths ("effect/Effect", "effect/Schema", ...) load only what is used.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const BARREL = /\bfrom\s+["']effect["']|\bimport\(\s*["']effect["']\s*\)/;

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (/\.(m?ts|mjs)$/.test(entry.name)) yield full;
  }
}

const offenders = [];
for (const file of walk(join(root, "src"))) {
  readFileSync(file, "utf8").split("\n").forEach((line, i) => {
    if (BARREL.test(line)) offenders.push(`${relative(root, file)}:${i + 1}: ${line.trim()}`);
  });
}

if (offenders.length > 0) {
  console.error('Import Effect modules by subpath (e.g. `import * as Effect from "effect/Effect"`), not from "effect":');
  for (const offender of offenders) console.error(`  ${offender}`);
  process.exit(1);
}
