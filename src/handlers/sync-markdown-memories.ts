/**
 * Markdown memory sync command — /memory-sync-markdown reconciles the SQLite
 * search mirror with authoritative Markdown memory files.
 */

import fs from 'node:fs';
import path from 'node:path';
import * as Data from 'effect/Data';
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DatabaseManager } from '../store/db.ts';
import {
  reconcileMarkdownFailureScopes,
  reconcileMarkdownMemoryScope,
  type MarkdownMemoryReconcileResult,
} from '../store/sqlite-memory-store.ts';
import { ENTRY_DELIMITER, MEMORY_FILE, USER_FILE } from '../constants.ts';
import { AGENT_ROOT } from '../paths.ts';
import {
  migrateExtensionRoot,
  type DatabaseMigrationFailure,
  type ExtensionRootMigrationOptions,
} from '../extension-root-migration.ts';
import { measureLifecycle } from '../lifecycle-timing.ts';
import { withMarkdownMutationLock } from '../store/markdown-mutation-lock.ts';

export interface BackfillCounters {
  filesScanned: number;
  entriesScanned: number;
  imported: number;
  skipped: number;
  removed: number;
  warnings: string[];
  failures: MarkdownSyncFailure[];
}

export type MarkdownSyncFailureCode = "read-error" | "lock-error" | "reconcile-error";

export interface MarkdownSyncFailure {
  scope: string;
  target: 'memory' | 'user' | 'failure';
  project: string | null;
  file: string | null;
  code: MarkdownSyncFailureCode;
  retryable: boolean;
  attempts: number;
  message: string;
}

export interface MigrationSyncOptions extends ExtensionRootMigrationOptions, SyncMarkdownOptions {
  onMigrationSucceeded?: () => void;
}

export interface SyncMarkdownOptions {
  force?: boolean;
  /**
   * Startup scope: reconcile only these project scopes (plus the global
   * files), so a pi startup never touches every projects-memory folder.
   * `undefined`/`null` keeps the full sweep used by /memory-sync-markdown.
   */
  onlyProjects?: string[] | null;
}

export class DatabaseMigrationSyncError extends Data.TaggedError("DatabaseMigrationSyncError")<{
  message: string;
  failure: DatabaseMigrationFailure;
  code: DatabaseMigrationFailure["code"];
  retryable: boolean;
}> {}

export class MarkdownSyncFailedError extends Data.TaggedError("MarkdownSyncFailedError")<{
  message: string;
  failures: MarkdownSyncFailure[];
  retryable: true;
}> {}

class SyncScopeError extends Error {
  constructor(readonly code: "read-error" | "reconcile-error", message: string) {
    super(message);
  }
}

interface SyncAttemptOutcome {
  filesScanned: number;
  entriesScanned: number;
  result: MarkdownMemoryReconcileResult;
}

function readEntries(filePath: string): string[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf-8').trim();
  if (!raw) return [];
  return raw.split(ENTRY_DELIMITER).map((entry) => entry.trim()).filter(Boolean);
}

function scanProjectDirs(agentRoot: string, globalDir: string, projectsMemoryDir = "projects-memory"): Array<{ name: string; memoryFile: string }> {
  const projectsRoot = path.resolve(agentRoot, projectsMemoryDir);
  const projects = new Map<string, string>();

  if (fs.existsSync(projectsRoot)) {
    for (const name of fs.readdirSync(projectsRoot)) {
      if (!isSafeProjectName(name, projectsRoot)) continue;
      const memoryFile = resolveAuthoritativeMemoryFile(projectsRoot, name);
      if (memoryFile) {
        projects.set(name, memoryFile);
      }
    }
  }

  const resolvedAgentRoot = path.resolve(agentRoot);
  const resolvedGlobalDir = path.resolve(globalDir);
  const globalDirName = path.dirname(resolvedGlobalDir) === resolvedAgentRoot
    ? path.basename(resolvedGlobalDir)
    : null;
  if (fs.existsSync(agentRoot)) {
    for (const name of fs.readdirSync(agentRoot)) {
      if ((globalDirName && name === globalDirName) || name === projectsMemoryDir || name === 'skills' || name.startsWith('.')) continue;
      if (projects.has(name)) continue;
      if (!isSafeProjectName(name, resolvedAgentRoot)) continue;
      const memoryFile = resolveAuthoritativeMemoryFile(resolvedAgentRoot, name);
      if (memoryFile) {
        projects.set(name, memoryFile);
      }
    }
  }

  return [...projects.entries()]
    .map(([name, memoryFile]) => ({ name, memoryFile }))
    .filter(({ memoryFile }) => fs.existsSync(memoryFile));
}

function realpathIfPresent(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path.resolve(filePath);
    throw error;
  }
}

function resolveAuthoritativeMemoryFile(root: string, projectName: string): string | null {
  const canonicalRoot = realpathIfPresent(root);
  if (!isSafeProjectName(projectName, path.resolve(root))) return null;

  const projectDir = path.join(root, projectName);
  let projectStat: fs.Stats;
  try {
    projectStat = fs.lstatSync(projectDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return path.join(canonicalRoot, projectName, MEMORY_FILE);
    }
    throw error;
  }
  if (projectStat.isSymbolicLink() || !projectStat.isDirectory()) return null;

  const canonicalProjectDir = fs.realpathSync(projectDir);
  if (path.dirname(canonicalProjectDir) !== canonicalRoot) return null;

  const memoryFile = path.join(projectDir, MEMORY_FILE);
  let memoryStat: fs.Stats;
  try {
    memoryStat = fs.lstatSync(memoryFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return path.join(canonicalProjectDir, MEMORY_FILE);
    }
    throw error;
  }
  if (memoryStat.isSymbolicLink() || !memoryStat.isFile()) return null;

  const canonicalMemoryFile = fs.realpathSync(memoryFile);
  if (path.dirname(canonicalMemoryFile) !== canonicalProjectDir || path.basename(canonicalMemoryFile) !== MEMORY_FILE) {
    return null;
  }
  return canonicalMemoryFile;
}

function isSafeProjectName(name: string, projectsRoot: string): boolean {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || path.isAbsolute(name)) {
    return false;
  }
  const projectDir = path.resolve(projectsRoot, name);
  return path.dirname(projectDir) === projectsRoot && path.basename(projectDir) === name;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function attemptScopeReconcile(
  dbManager: DatabaseManager,
  filePath: string | null,
  target: MarkdownSyncFailure['target'],
  project: string | null,
  options?: SyncMarkdownOptions,
): Promise<SyncAttemptOutcome> {
  const exists = filePath ? fs.existsSync(filePath) : false;
  let entries: string[] = [];
  if (filePath && exists) {
    try {
      entries = readEntries(filePath);
    } catch (error) {
      throw new SyncScopeError("read-error", errorMessage(error));
    }
  }
  try {
    const result = target === 'failure'
      ? reconcileMarkdownFailureScopes(dbManager, entries, options)
      : reconcileMarkdownMemoryScope(dbManager, entries, target, project, options);
    return { filesScanned: filePath && exists ? 1 : 0, entriesScanned: entries.length, result };
  } catch (error) {
    throw new SyncScopeError("reconcile-error", errorMessage(error));
  }
}

type SyncScopeResult =
  | { ok: true; outcome: SyncAttemptOutcome }
  | { ok: false; code: MarkdownSyncFailureCode; attempts: number; message: string };

async function reconcileUnlockedScope(
  dbManager: DatabaseManager,
  filePath: string | null,
  target: MarkdownSyncFailure['target'],
  project: string | null,
  options?: SyncMarkdownOptions,
): Promise<SyncScopeResult> {
  try {
    return { ok: true, outcome: await attemptScopeReconcile(dbManager, filePath, target, project, options) };
  } catch (error) {
    return {
      ok: false,
      code: error instanceof SyncScopeError ? error.code : "reconcile-error",
      attempts: 1,
      message: errorMessage(error),
    };
  }
}

async function reconcileFileScope(
  dbManager: DatabaseManager,
  filePath: string | null,
  target: MarkdownSyncFailure['target'],
  project: string | null,
  options?: SyncMarkdownOptions,
): Promise<SyncScopeResult> {
  if (!filePath) {
    return reconcileUnlockedScope(dbManager, filePath, target, project, options);
  }

  let attempts = 0;
  try {
    const outcome = await withMarkdownMutationLock(filePath, async () => {
      let lastError: unknown;
      for (let attempt = 1; attempt <= 2; attempt++) {
        attempts = attempt;
        try {
          return await attemptScopeReconcile(dbManager, filePath, target, project, options);
        } catch (error) {
          lastError = error;
          if (error instanceof SyncScopeError && attempt < 2) continue;
          throw error;
        }
      }
      throw lastError;
    });
    return { ok: true, outcome };
  } catch (error) {
    if (error instanceof SyncScopeError) {
      return { ok: false, code: error.code, attempts: Math.max(attempts, 1), message: error.message };
    }
    return { ok: false, code: "lock-error", attempts: 1, message: errorMessage(error) };
  }
}

function recordSyncFailure(
  counters: BackfillCounters,
  failure: Omit<MarkdownSyncFailure, 'retryable'>,
): void {
  counters.failures.push({
    scope: failure.scope,
    target: failure.target,
    project: failure.project,
    file: failure.file,
    code: failure.code,
    retryable: true,
    attempts: failure.attempts,
    message: failure.message,
  });
  counters.warnings.push(`${failure.scope}/${failure.target}: ${failure.message}`);
}

function applySyncSuccess(
  counters: BackfillCounters,
  scope: string,
  target: MarkdownSyncFailure['target'],
  outcome: SyncAttemptOutcome,
): void {
  counters.filesScanned += outcome.filesScanned;
  counters.entriesScanned += outcome.entriesScanned;
  counters.imported += outcome.result.inserted;
  counters.skipped += outcome.result.existing;
  counters.removed += outcome.result.removed;
  if (outcome.result.degraded) {
    counters.warnings.push(
      `${scope}/${target}: FTS5 search index error (${outcome.result.degradedReason}); run /memory-sync-markdown to rebuild`,
    );
  }
}

async function syncMarkdownMemoriesInternal(
  dbManager: DatabaseManager,
  globalDir: string,
  projectsMemoryDir?: string,
  agentRoot = AGENT_ROOT,
  options?: SyncMarkdownOptions,
): Promise<BackfillCounters & { projectCount: number }> {
  const counters: BackfillCounters = {
    filesScanned: 0,
    entriesScanned: 0,
    imported: 0,
    skipped: 0,
    removed: 0,
    warnings: [],
    failures: [],
  };

  const globalMemoryFile = path.join(globalDir, MEMORY_FILE);
  const globalUserFile = path.join(globalDir, USER_FILE);
  const globalFailureFile = path.join(globalDir, 'failures.md');

  const reconcileFile = async (
    filePath: string | null,
    target: 'memory' | 'user' | 'failure',
    project: string | null = null,
  ) => {
    const scope = path.basename(project ?? 'global');
    const result = await reconcileFileScope(dbManager, filePath, target, project, options);
    if (result.ok) {
      applySyncSuccess(counters, scope, target, result.outcome);
    } else {
      recordSyncFailure(counters, {
        scope,
        target,
        project,
        file: filePath,
        code: result.code,
        attempts: result.attempts,
        message: result.message,
      });
    }
  };

  await reconcileFile(globalMemoryFile, 'memory');
  await reconcileFile(globalUserFile, 'user');
  await reconcileFile(globalFailureFile, 'failure');

  const scopedProjects = options?.onlyProjects ?? null;
  if (scopedProjects) {
    const projectsRoot = path.resolve(agentRoot, projectsMemoryDir ?? 'projects-memory');
    for (const projectName of new Set(scopedProjects)) {
      const memoryFile = resolveAuthoritativeMemoryFile(projectsRoot, projectName);
      await reconcileFile(memoryFile, 'memory', projectName);
    }
    return { ...counters, projectCount: new Set(scopedProjects).size };
  }

  const projects = scanProjectDirs(agentRoot, globalDir, projectsMemoryDir);
  const projectFiles = new Map(projects.map((project) => [project.name, project.memoryFile]));
  const mirroredProjects = dbManager.getDb().prepare(`
    SELECT DISTINCT project
    FROM memories
    WHERE project IS NOT NULL AND target = 'memory'
  `).all() as Array<{ project: string }>;
  const projectNames = new Set([
    ...projectFiles.keys(),
    ...mirroredProjects.map(({ project }) => project),
  ]);
  const projectsRoot = path.resolve(agentRoot, projectsMemoryDir ?? 'projects-memory');
  for (const projectName of projectNames) {
    const memoryFile = projectFiles.get(projectName)
      ?? resolveAuthoritativeMemoryFile(projectsRoot, projectName);
    await reconcileFile(memoryFile, 'memory', projectName);
  }

  return { ...counters, projectCount: projectNames.size };
}

export async function syncMarkdownMemoriesToSqlite(
  dbManager: DatabaseManager,
  globalDir: string,
  projectsMemoryDir?: string,
  agentRoot = AGENT_ROOT,
  options?: SyncMarkdownOptions,
): Promise<BackfillCounters & { projectCount: number }> {
  return measureLifecycle("sync.markdown", () =>
    syncMarkdownMemoriesInternal(dbManager, globalDir, projectsMemoryDir, agentRoot, options));
}

export async function migrateThenSyncMarkdownMemories(
  dbManager: DatabaseManager,
  legacyGlobalDir: string | null,
  globalDir: string,
  projectsMemoryDir?: string,
  agentRoot = AGENT_ROOT,
  migrationOptions: MigrationSyncOptions = {},
): Promise<BackfillCounters & { projectCount: number }> {
  if (legacyGlobalDir) {
    const migration = await migrateExtensionRoot(legacyGlobalDir, globalDir, migrationOptions);
    const sessionsFailure = migration.criticalFailures.find((failure) => failure.name === 'sessions.db');
    if (sessionsFailure) {
      throw new DatabaseMigrationSyncError({
        message: `sessions.db migration failed: ${sessionsFailure.message}`,
        failure: sessionsFailure,
        code: sessionsFailure.code,
        retryable: sessionsFailure.retryable,
      });
    }
    migrationOptions.onMigrationSucceeded?.();
  }
  const counters = await syncMarkdownMemoriesToSqlite(dbManager, globalDir, projectsMemoryDir, agentRoot, {
    force: migrationOptions.force,
    onlyProjects: migrationOptions.onlyProjects,
  });
  if (counters.failures.length > 0) {
    throw new MarkdownSyncFailedError({
      message: `Markdown sync failed: ${counters.failures.length} scope(s) failed — ${counters.warnings[0] ?? counters.failures[0].message}`,
      failures: counters.failures,
      retryable: true,
    });
  }
  return counters;
}

export function registerSyncMarkdownMemoriesCommand(
  pi: ExtensionAPI,
  dbManager: DatabaseManager,
  globalDir: string,
  projectsMemoryDir?: string,
  agentRoot = AGENT_ROOT,
): void {
  pi.registerCommand('memory-sync-markdown', {
    description: 'Reconcile the SQLite search mirror with Markdown memories',
    handler: async (_args, ctx: ExtensionCommandContext) => {
      ctx.ui.notify('🔄 Reconciling the SQLite search mirror with Markdown memories...', 'info');

      try {
        const counters = await syncMarkdownMemoriesToSqlite(dbManager, globalDir, projectsMemoryDir, agentRoot, { force: true });

        if (counters.failures.length > 0) {
          const first = counters.failures[0];
          ctx.ui.notify(
            `❌ Markdown sync failed: ${counters.failures.length} scope(s) failed — ${first.scope}/${first.target}: ${first.message}; re-run /memory-sync-markdown to retry failed scopes.`,
            'error',
          );
          return;
        }

        let output = `\n✅ Markdown → SQLite sync complete!\n\n`;
        output += `📊 Results:\n`;
        output += `├─ Files scanned: ${counters.filesScanned}\n`;
        output += `├─ Entries scanned: ${counters.entriesScanned}\n`;
        output += `├─ Imported into SQLite: ${counters.imported}\n`;
        output += `├─ Skipped as duplicates: ${counters.skipped}\n`;
        output += `└─ Removed orphaned rows: ${counters.removed}\n`;

        if (counters.projectCount > 0) {
          output += `\n📁 Project memories scanned: ${counters.projectCount}\n`;
        }

        if (counters.warnings.length > 0) {
          output += `\n⚠️ Warnings (${counters.warnings.length}):\n`;
          for (const warning of counters.warnings.slice(0, 5)) {
            output += `├─ ${warning}\n`;
          }
          if (counters.warnings.length > 5) {
            output += `└─ ... and ${counters.warnings.length - 5} more\n`;
          }
        }

        output += `\n💡 Re-running this command is safe — existing SQLite rows are de-duplicated.`;
        ctx.ui.notify(output, 'info');
      } catch (err) {
        ctx.ui.notify(`❌ Markdown sync failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    },
  });
}
