import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ENTRY_DELIMITER, MEMORY_FILE } from "./constants.ts";
import { measureLifecycleSync } from "./lifecycle-timing.ts";
import { tryAcquireMarkdownMutationLock } from "./store/markdown-mutation-lock.ts";

const MIGRATION_TEMP_PREFIX = ".pi-hermes-migration-";
const MIGRATION_TEMP_PATTERN = /^\.pi-hermes-migration-(\d+)-[0-9a-fA-F-]{36}\.tmp$/;

export type ProjectMemoryFailureCode = "read-failed" | "write-failed" | "rename-failed";

export interface ProjectMemoryMigrationFailure {
  project: string;
  source: string;
  target: string;
  code: ProjectMemoryFailureCode;
  retryable: boolean;
  message: string;
}

export interface ProjectMemoryMigrationResult {
  scanned: number;
  copied: number;
  merged: number;
  skipped: number;
  warnings: string[];
  failures: ProjectMemoryMigrationFailure[];
}

export interface ProjectMemoryMigrationOptions {
  renameFile?: (temp: string, target: string) => void;
}

class ProjectWriteError extends Error {
  constructor(readonly code: ProjectMemoryFailureCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

function readEntries(filePath: string): string[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf-8").trim();
  if (!raw) return [];
  return raw.split(ENTRY_DELIMITER).map((entry) => entry.trim()).filter(Boolean);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function cleanAbandonedTemps(directory: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const match = MIGRATION_TEMP_PATTERN.exec(name);
    if (!match || processIsAlive(Number(match[1]))) continue;
    try {
      fs.unlinkSync(path.join(directory, name));
    } catch {
      // Best effort: live owners keep their temporary.
    }
  }
}

function readExistingFileMode(filePath: string): number | undefined {
  try {
    const existing = fs.statSync(filePath);
    return existing.isFile() ? existing.mode & 0o777 : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ProjectWriteError("write-failed", errorMessage(error), { cause: error });
  }
}

function writeTempFile(temp: string, entries: string[], mode: number | undefined): void {
  try {
    fs.writeFileSync(temp, entries.join(ENTRY_DELIMITER), mode === undefined
      ? { encoding: "utf-8" }
      : { encoding: "utf-8", mode });
  } catch (error) {
    throw new ProjectWriteError("write-failed", errorMessage(error), { cause: error });
  }
}

function renameTempFile(temp: string, target: string, options: ProjectMemoryMigrationOptions): void {
  try {
    (options.renameFile ?? ((source: string, target: string) => fs.renameSync(source, target)))(temp, target);
  } catch (error) {
    throw new ProjectWriteError("rename-failed", errorMessage(error), { cause: error });
  }
}

function writeEntries(
  filePath: string,
  entries: string[],
  options: ProjectMemoryMigrationOptions,
): void {
  const directory = path.dirname(filePath);
  try {
    fs.mkdirSync(directory, { recursive: true });
  } catch (error) {
    throw new ProjectWriteError("write-failed", errorMessage(error), { cause: error });
  }

  const mode = readExistingFileMode(filePath);
  const temp = path.join(directory, `${MIGRATION_TEMP_PREFIX}${process.pid}-${randomUUID()}.tmp`);
  try {
    writeTempFile(temp, entries, mode);
    renameTempFile(temp, filePath, options);
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Rename removed it or cleanup is best effort.
    }
  }
}

function isLegacyProjectDir(agentRoot: string, projectsMemoryDir: string, name: string): boolean {
  if (name === "memory" || name === "pi-hermes-memory" || name === "skills" || name === projectsMemoryDir) return false;
  if (name.startsWith(".")) return false;

  const dir = path.join(agentRoot, name);
  return fs.existsSync(dir) && fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, MEMORY_FILE));
}

function mergeProjectFile(
  target: string,
  legacy: string[],
  options: ProjectMemoryMigrationOptions,
): "copied" | "merged" | "skipped" {
  const lease = tryAcquireMarkdownMutationLock(target);
  if (!lease) throw new ProjectWriteError("write-failed", "Project memory is in use; retry migration later.");
  try {
    cleanAbandonedTemps(path.dirname(target));
    if (!fs.existsSync(target)) {
      writeEntries(target, legacy, options);
      return "copied";
    }
    const entries = readEntries(target);
    const originalCount = entries.length;
    const seen = new Set(entries);
    for (const entry of legacy) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      entries.push(entry);
    }
    if (entries.length === originalCount) return "skipped";
    writeEntries(target, entries, options);
    return "merged";
  } finally {
    lease.release();
  }
}

function migrateLegacyProjectMemoryDirsInternal(
  agentRoot: string,
  projectsMemoryDir: string,
  options: ProjectMemoryMigrationOptions,
): ProjectMemoryMigrationResult {
  const result: ProjectMemoryMigrationResult = {
    scanned: 0,
    copied: 0,
    merged: 0,
    skipped: 0,
    warnings: [],
    failures: [],
  };

  if (!fs.existsSync(agentRoot)) return result;

  const projectsRoot = path.join(agentRoot, projectsMemoryDir);

  for (const name of fs.readdirSync(agentRoot)) {
    if (!isLegacyProjectDir(agentRoot, projectsMemoryDir, name)) continue;
    result.scanned++;

    const legacyFile = path.join(agentRoot, name, MEMORY_FILE);
    const targetFile = path.join(projectsRoot, name, MEMORY_FILE);

    try {
      const legacyEntries = readEntries(legacyFile);
      const outcome = legacyEntries.length ? mergeProjectFile(targetFile, legacyEntries, options) : "skipped";
      result[outcome]++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof ProjectWriteError ? err.code : "read-failed";
      result.warnings.push(`${name}: ${message}`);
      result.failures.push({
        project: name,
        source: legacyFile,
        target: targetFile,
        code,
        retryable: true,
        message,
      });
    }
  }

  return result;
}

export function migrateLegacyProjectMemoryDirs(
  agentRoot: string,
  projectsMemoryDir = "projects-memory",
  options: ProjectMemoryMigrationOptions = {},
): ProjectMemoryMigrationResult {
  return measureLifecycleSync(
    "project-migration.sweep",
    () => migrateLegacyProjectMemoryDirsInternal(agentRoot, projectsMemoryDir, options),
  );
}
