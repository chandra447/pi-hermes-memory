import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, beforeEach, afterEach } from "node:test";

import { MemoryStore } from "../../src/store/memory-store.js";
import { reconcileMemoryArtifacts } from "../../src/store/memory-reconcile.js";
import {
  DEFAULT_MEMORY_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  MEMORY_FILE,
} from "../../src/constants.js";
import type { MemoryConfig } from "../../src/types.js";
import { rmTestDir } from "../helpers/cleanup.js";

let TMP_DIR = "";
let globalDir = "";
let projectsRoot = "";

function makeConfig(): MemoryConfig {
  return {
    memoryMode: "legacy-inject",
    memoryCharLimit: DEFAULT_MEMORY_CHAR_LIMIT,
    userCharLimit: DEFAULT_USER_CHAR_LIMIT,
    projectCharLimit: 5000,
    nudgeInterval: 10,
    reviewEnabled: false,
    flushOnCompact: false,
    flushOnShutdown: false,
    flushMinTurns: 6,
    autoConsolidate: false,
    correctionDetection: false,
    failureInjectionEnabled: true,
    failureInjectionMaxAgeDays: 7,
    failureInjectionMaxEntries: 5,
    nudgeToolCalls: 15,
    memoryDir: globalDir,
    projectsMemoryDir: projectsRoot,
  };
}

type Kind = "recovery" | "retired" | "conflict";

function artifactPath(dir: string, kind: Kind, index = 0): string {
  const suffix = kind === "conflict" ? "conflict-local" : kind;
  return path.join(dir, `.${MEMORY_FILE}.${suffix}-${Date.now() + index}-${randomUUID()}`);
}

async function writeFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf-8");
}

describe("memory artifact reconciliation", { concurrency: 1 }, () => {
  beforeEach(async () => {
    TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "pi-reconcile-test-"));
    globalDir = path.join(TMP_DIR, "global");
    projectsRoot = path.join(TMP_DIR, "projects-memory");
    await fs.mkdir(globalDir, { recursive: true });
    await fs.mkdir(projectsRoot, { recursive: true });
  });

  afterEach(async () => {
    await rmTestDir(TMP_DIR);
  });

  it("classifies snapshot-only entries with the ledger and never re-imports", async () => {
    const store = new MemoryStore(makeConfig());
    await store.loadFromDisk();
    await store.add("memory", "acknowledged and lost");
    await store.add("memory", "deleted on purpose");
    await store.add("memory", "still live");
    assert.equal((await store.remove("memory", "deleted on purpose")).success, true);

    // Simulate a loss: the acknowledged entry is gone from the live file while
    // a recovery snapshot still holds it.
    const live = await fs.readFile(path.join(globalDir, MEMORY_FILE), "utf-8");
    const surviving = live.split("\n§\n").filter((entry) => !entry.includes("acknowledged and lost"));
    await writeFile(path.join(globalDir, MEMORY_FILE), surviving.join("\n§\n"));
    assert.equal(
      (await fs.readFile(path.join(globalDir, MEMORY_FILE), "utf-8")).includes("acknowledged and lost"),
      false,
    );
    // add() already wrote snapshots holding the removed entry; add one for the
    // acknowledged-then-lost entry and one with no ledger record at all.
    const lostArtifact = artifactPath(globalDir, "recovery", 1);
    await writeFile(lostArtifact, "acknowledged and lost");
    const removedArtifact = artifactPath(globalDir, "retired", 2);
    await writeFile(removedArtifact, "deleted on purpose");
    const unknownArtifact = artifactPath(globalDir, "conflict", 3);
    await writeFile(unknownArtifact, "written by an editor");

    const archivePath = path.join(TMP_DIR, "archive", "MEMORY-2026-11.md");
    await writeFile(archivePath, "acknowledged and lost\n§\nsome other archived entry");

    const before = await fs.readFile(path.join(globalDir, MEMORY_FILE), "utf-8");
    const report = await reconcileMemoryArtifacts({
      config: makeConfig(),
      globalDir,
      archivePaths: [archivePath],
    });

    assert.equal(await fs.readFile(path.join(globalDir, MEMORY_FILE), "utf-8"), before);
    assert.equal(report.totals.stores, 1);
    assert.equal(report.totals.unaccounted, 1);
    assert.equal(report.totals.removed, 1);
    assert.equal(report.totals.unknown, 1);
    assert.equal(report.totals.archived, 1);
    assert.equal(report.stores[0].liveEntries, 1);

    const byPreview = new Map(report.stores[0].findings.map((finding) => [finding.preview, finding]));
    const lost = byPreview.get("acknowledged and lost");
    assert.equal(lost?.classification, "unaccounted");
    assert.deepEqual(lost?.archives, ["archive"]);
    assert.deepEqual(byPreview.get("deleted on purpose")?.classification, "removed");
    assert.deepEqual(byPreview.get("written by an editor")?.classification, "unknown");
    assert.equal(byPreview.has("still live"), false);
  });

  it("reports a project store and merges an entry repeated across snapshots", async () => {
    const projectDir = path.join(projectsRoot, "demo-project");
    await writeFile(path.join(projectDir, MEMORY_FILE), "project survivor");
    await writeFile(artifactPath(projectDir, "recovery"), "project lost entry");
    await writeFile(artifactPath(projectDir, "retired"), "project lost entry");
    await writeFile(artifactPath(projectDir, "conflict"), "project lost entry");

    const report = await reconcileMemoryArtifacts({ config: makeConfig(), globalDir });

    assert.equal(report.totals.stores, 2);
    const project = report.stores.find((store) => store.label === "demo-project");
    assert.ok(project, "project store reported");
    assert.equal(project.liveEntries, 1);
    assert.equal(project.findings.length, 1);
    assert.equal(project.findings[0].classification, "unknown");
    assert.equal(project.findings[0].artifacts.length, 3);
  });

  it("reports an unreadable archive instead of throwing", async () => {
    await writeFile(path.join(globalDir, MEMORY_FILE), "live");
    const report = await reconcileMemoryArtifacts({
      config: makeConfig(),
      globalDir,
      archivePaths: [path.join(TMP_DIR, "missing-archive")],
    });
    assert.equal(report.archiveFailures.length, 1);
    assert.equal(report.archiveFailures[0].path, path.join(TMP_DIR, "missing-archive"));
  });
});
