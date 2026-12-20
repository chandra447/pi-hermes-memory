import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");

const POISON_REQUIRE = [
  'import Module from "node:module";',
  'import path from "node:path";',
  "const original = Module.prototype.require;",
  "Module.prototype.require = function (id: string) {",
  '  if (id === "node:sqlite") {',
  "    throw Object.assign(new Error(\"No such built-in module: node:sqlite\"), { code: \"ERR_UNKNOWN_BUILTIN_MODULE\" });",
  "  }",
  "  return original.apply(this, arguments as never);",
  "};",
].join("\n");

/**
 * Run `body` in a child process where `require("node:sqlite")` always fails,
 * standing in for a runtime that does not ship the built-in SQLite module.
 */
function runWithoutNodeSqlite(body: string): { status: number | null; output: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-lazy-sqlite-"));
  try {
    const child = path.join(dir, "probe.mts");
    fs.writeFileSync(child, `${POISON_REQUIRE}\n${body}\n`);
    const result = spawnSync(process.execPath, ["--import", "tsx", child], { encoding: "utf-8" });
    return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Regression guard for issue #117: a module-scope SQLite load turned an
 * unloadable driver into "Failed to load extension", bricking the extension
 * instead of failing at the point of use.
 */
describe("SQLite loading is deferred past extension load", () => {
  it("imports the extension-load module graph without loading node:sqlite", () => {
    // Dynamic import: the specifiers are absolute paths built at runtime so the
    // poisoned require hook is installed before the graph is evaluated.
    const moduleUrls = [
      path.join(srcRoot, "extension-root-migration.ts"),
      path.join(srcRoot, "store/db.ts"),
      path.join(srcRoot, "store/atomic-lock-coordinator.ts"),
    ].map((specifier) => pathToFileURL(specifier).href);
    const body = [
      `for (const specifier of ${JSON.stringify(moduleUrls)}) {`,
      "  await import(specifier);",
      "}",
      'console.log("IMPORTED_OK");',
    ].join("\n");

    const { status, output } = runWithoutNodeSqlite(body);
    assert.match(output, /IMPORTED_OK/);
    assert.equal(status, 0);
  });

  it("still fails loudly when SQLite is actually used", () => {
    const coordinatorUrl = pathToFileURL(
      path.join(srcRoot, "store/atomic-lock-coordinator.ts"),
    ).href;
    const body = [
      `const { AtomicLockCoordinator } = await import(${JSON.stringify(coordinatorUrl)});`,
      'const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-lazy-sqlite-use-"));',
      'new AtomicLockCoordinator(path.join(dir, "locks.sqlite")).tryAcquire("k", { staleMs: 1000 });',
    ].join("\n");

    const { status, output } = runWithoutNodeSqlite(
      `import fs from "node:fs";\nimport os from "node:os";\n${body}`,
    );
    assert.notEqual(status, 0);
    assert.match(output, /node:sqlite/);
  });
});
