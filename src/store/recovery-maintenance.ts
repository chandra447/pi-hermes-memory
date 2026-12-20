/**
 * One-shot snapshot retention sweep across every memory store on disk (#202).
 *
 * Snapshot pruning normally runs inside saveToDisk(), so a store that stops
 * being written keeps its .recovery-* and .retired-* artifacts forever. This
 * sweep applies the identical per-file policy to dormant stores once per
 * session start. Enumeration never follows symlinks and never enters hidden
 * or nested directories.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveProjectsRoot } from "../paths.ts";
import { MemoryMaintenanceError, MemoryStore } from "./memory-store.ts";
import type { MemoryConfig } from "../types.ts";

export interface RecoveryMaintenanceOptions {
  config: MemoryConfig;
  globalDir: string;
}

export type RecoveryMaintenanceFailureCode =
  | "lock_failed"
  | "read_failed"
  | "prune_failed"
  | "maintenance_failed";

export interface RecoveryMaintenanceFailure {
  path: string;
  code: RecoveryMaintenanceFailureCode;
}

export interface RecoveryMaintenanceResult {
  storesMaintained: number;
  failedStores: string[];
  absentEntryArtifactsRetained: number;
  absentEntryArtifactsDropped: number;
  failures: RecoveryMaintenanceFailure[];
}

// loadConfig only ever stores a single AGENT_ROOT-relative segment here; an
// absolute value is a direct-injection seam for tests and embedding hosts.
function resolveProjectsRootFor(projectsMemoryDir: MemoryConfig["projectsMemoryDir"]): string {
  return projectsMemoryDir && path.isAbsolute(projectsMemoryDir)
    ? projectsMemoryDir
    : resolveProjectsRoot(projectsMemoryDir);
}

export async function listMemoryStoreDirs(options: RecoveryMaintenanceOptions): Promise<string[]> {
  const dirs = [options.globalDir];
  const projectsRoot = resolveProjectsRootFor(options.config.projectsMemoryDir);
  let entries;
  try {
    entries = await fs.readdir(projectsRoot, { withFileTypes: true });
  } catch {
    return dirs;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (entry.name.startsWith(".") || entry.name === "skills") continue;
    dirs.push(path.join(projectsRoot, entry.name));
  }
  return dirs;
}

export async function runRecoveryMaintenance(options: RecoveryMaintenanceOptions): Promise<RecoveryMaintenanceResult> {
  const result: RecoveryMaintenanceResult = {
    storesMaintained: 0,
    failedStores: [],
    absentEntryArtifactsRetained: 0,
    absentEntryArtifactsDropped: 0,
    failures: [],
  };
  for (const memoryDir of await listMemoryStoreDirs(options)) {
    // Retention may compare a candidate with live entries but never restores them.
    const store = new MemoryStore({ ...options.config, memoryDir });
    try {
      const counts = await store.maintainRecoveryFiles();
      result.storesMaintained++;
      result.absentEntryArtifactsRetained += counts?.absentEntryArtifactsRetained ?? 0;
      result.absentEntryArtifactsDropped += counts?.absentEntryArtifactsDropped ?? 0;
    } catch (error) {
      result.failedStores.push(memoryDir);
      result.failures.push({
        path: memoryDir,
        code: error instanceof MemoryMaintenanceError ? error.code : "maintenance_failed",
      });
    }
  }
  return result;
}
