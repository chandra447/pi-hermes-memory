import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseManager } from './db.ts';
import { classifySessionFile, matchesSessionExcludeDir } from './session-parser.ts';
import {
  matchesFailureRecord,
  readFailureRecord,
  SESSION_FAILURE_PREFIX,
  type SessionFailureRecord,
} from './session-checkpoint.ts';

/** Streamed history discovery yields to foreground work at this cadence. */
export const SESSION_DISCOVERY_YIELD_MS = 8;

export interface SessionDiscoveryOptions {
  projectDir?: string;
  activeProjectDir?: string;
  excludeDirs?: string[];
  retentionCutoffMs?: number;
  /** `manual` includes stored-matched and previously failed files for a full re-import. */
  mode?: 'incremental' | 'manual';
  signal?: AbortSignal;
  onFileSeen?: (count: number) => void;
}

export interface SessionDiscoveryCandidate {
  path: string;
  size: number;
  mtimeMs: number;
  classification: 'session' | 'damaged';
  /** Lower values win mtime ties; the active project is 0. */
  priority: number;
}

export interface SessionDiscoverySummary {
  sessionFiles: number;
  nonSessionFiles: number;
  projectCount: number;
}

export interface SessionDiscoveryResult {
  candidates: SessionDiscoveryCandidate[];
  filesSeen: number;
  sessionsSkipped: number;
  nonSessionSkipped: number;
  expiredSkipped: number;
  /** Session-shaped files seen during discovery, including stored/expired skips in manual mode. */
  sessionFileCount: number;
  /** Distinct project directories containing session-shaped files. */
  projectCount: number;
  retainedFiles: boolean;
  errors: string[];
  /** Failure-record paths not seen by a full-scope scan and safe to prune. */
  missingFailurePaths: string[];
}

interface FileMetadata {
  path: string;
  size: number;
  mtimeMs: number;
}

interface DiscoveryContext {
  dbManager: DatabaseManager;
  retentionCutoffMs: number;
  mode: 'incremental' | 'manual';
  signal?: AbortSignal;
  filesSeen: number;
  sessionsSkipped: number;
  nonSessionSkipped: number;
  expiredSkipped: number;
  retainedFiles: boolean;
  sessionFileCount: number;
  projectNames: Set<string>;
  rootProjectName: string;
  errors: string[];
  candidates: SessionDiscoveryCandidate[];
  onFileSeen?: (count: number) => void;
  remainingFailurePaths?: Set<string>;
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readDirectoryEntries(dirPath: string, signal: AbortSignal | undefined): Promise<fs.Dirent[]> {
  throwIfAborted(signal);
  const dir = await fs.promises.opendir(dirPath);
  const entries: fs.Dirent[] = [];
  try {
    for (;;) {
      throwIfAborted(signal);
      const entry = await dir.read();
      if (!entry) break;
      entries.push(entry);
    }
  } finally {
    try { await dir.close(); } catch { /* directory already closed */ }
  }
  return entries;
}

async function isDirectoryEntry(entry: fs.Dirent, fullPath: string): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await fs.promises.stat(fullPath)).isDirectory();
  } catch {
    return false;
  }
}

async function isFileEntry(entry: fs.Dirent, fullPath: string): Promise<boolean> {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await fs.promises.stat(fullPath)).isFile();
  } catch {
    return false;
  }
}

function isWithinRetention(mtimeMs: number, retentionCutoffMs: number): boolean {
  return retentionCutoffMs <= 0 || mtimeMs >= retentionCutoffMs;
}

function storedFileMatches(dbManager: DatabaseManager, metadata: FileMetadata): boolean {
  try {
    const row = dbManager.getDb().prepare(
      'SELECT size, mtime_ms, projection FROM session_files WHERE path = ?',
    ).get(metadata.path) as { size: number; mtime_ms: number; projection: string } | undefined;
    return Boolean(
      row
      && row.size === metadata.size
      && row.mtime_ms === metadata.mtimeMs
      && row.projection === dbManager.sessionProjectionKey,
    );
  } catch {
    return false;
  }
}

function failureRecordMatches(dbManager: DatabaseManager, metadata: FileMetadata): boolean {
  try {
    const record: SessionFailureRecord | undefined = readFailureRecord(dbManager, metadata.path);
    return matchesFailureRecord(record, metadata);
  } catch {
    return false;
  }
}

export function sortSessionCandidatesNewestFirst(candidates: SessionDiscoveryCandidate[]): void {
  candidates.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

async function discoverPaths(
  sessionsDir: string,
  options: SessionDiscoveryOptions,
  signal: AbortSignal | undefined,
  onError: (message: string) => void,
): Promise<{ file: string; priority: number }[]> {
  const found: { file: string; priority: number }[] = [];
  const active = options.activeProjectDir ?? null;
  const excludes = options.excludeDirs ?? [];

  const addProjectFiles = async (projectName: string): Promise<void> => {
    const dirPath = path.join(sessionsDir, projectName);
    let entries: fs.Dirent[];
    try {
      entries = await readDirectoryEntries(dirPath, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        onError(`Error indexing ${dirPath}: ${errorMessage(error)}`);
      }
      return;
    }
    for (const entry of entries) {
      throwIfAborted(signal);
      const fullPath = path.join(dirPath, entry.name);
      if (!entry.name.endsWith('.jsonl')) continue;
      if (await isFileEntry(entry, fullPath)) {
        found.push({ file: fullPath, priority: active !== null && projectName === active ? 0 : 1 });
      }
    }
  };

  if (options.projectDir) {
    await addProjectFiles(options.projectDir);
    return found;
  }

  let rootEntries: fs.Dirent[];
  try {
    rootEntries = await readDirectoryEntries(sessionsDir, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      onError(`Error indexing ${sessionsDir}: ${errorMessage(error)}`);
    }
    return found;
  }

  const projectDirs: string[] = [];
  const rootFiles: string[] = [];
  for (const entry of rootEntries) {
    throwIfAborted(signal);
    const fullPath = path.join(sessionsDir, entry.name);
    if (await isDirectoryEntry(entry, fullPath)) {
      if (!matchesSessionExcludeDir(entry.name, excludes)) projectDirs.push(entry.name);
    } else if (entry.name.endsWith('.jsonl') && await isFileEntry(entry, fullPath)) {
      rootFiles.push(fullPath);
    }
  }

  // Scan the active project first; equal mtimes are then resolved by priority.
  projectDirs.sort((a, b) => {
    if (a === active) return -1;
    if (b === active) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  for (const projectName of projectDirs) {
    throwIfAborted(signal);
    await addProjectFiles(projectName);
  }
  for (const file of rootFiles) {
    found.push({ file, priority: 1 });
  }
  return found;
}

async function inspectDiscoveredFile(
  context: DiscoveryContext,
  file: string,
  priority: number,
  maybeYield: () => Promise<void>,
): Promise<void> {
  const { dbManager, retentionCutoffMs, mode } = context;
  await maybeYield();
  throwIfAborted(context.signal);
  context.filesSeen++;
  context.onFileSeen?.(context.filesSeen);
  context.remainingFailurePaths?.delete(file);

  let metadata: FileMetadata;
  try {
    const stat = await fs.promises.stat(file);
    metadata = { path: file, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
  } catch (error) {
    context.errors.push(`Error indexing ${file}: ${errorMessage(error)}`);
    return;
  }
  const withinRetention = isWithinRetention(metadata.mtimeMs, retentionCutoffMs);
  if (mode === 'incremental') {
    if (!withinRetention) {
      context.expiredSkipped++;
      return;
    }
    context.retainedFiles = true;
    if (storedFileMatches(dbManager, metadata)) {
      context.sessionsSkipped++;
      return;
    }
  }

  let classification: 'session' | 'non-session' | 'damaged';
  try {
    classification = classifySessionFile(file);
  } catch (error) {
    context.errors.push(`Error indexing ${file}: ${errorMessage(error)}`);
    return;
  }
  if (classification === 'non-session') {
    context.nonSessionSkipped++;
    return;
  }
  context.sessionFileCount++;
  const parent = path.basename(path.dirname(file));
  if (parent !== context.rootProjectName) context.projectNames.add(parent);

  if (!withinRetention) {
    context.expiredSkipped++;
    return;
  }
  context.retainedFiles = true;

  if (mode === 'incremental' && classification === 'damaged' && failureRecordMatches(dbManager, metadata)) {
    return;
  }
  context.candidates.push({
    path: file,
    size: metadata.size,
    mtimeMs: metadata.mtimeMs,
    classification,
    priority,
  });
  await maybeYield();
}

/**
 * Asynchronously walk the sessions tree, classifying only changed candidates
 * and yielding to the event loop at least every 8 ms even on skip paths.
 */
export async function discoverSessionHistory(
  dbManager: DatabaseManager,
  sessionsDir: string,
  options: SessionDiscoveryOptions = {},
): Promise<SessionDiscoveryResult> {
  const signal = options.signal;
  let remainingFailurePaths: Set<string> | undefined;
  if (!options.projectDir) {
    try {
      const rows = dbManager.getDb().prepare(
        'SELECT key FROM extension_metadata WHERE key LIKE ?',
      ).all(`${SESSION_FAILURE_PREFIX}%`) as Array<{ key: string }>;
      remainingFailurePaths = new Set(rows.map((row) => row.key.slice(SESSION_FAILURE_PREFIX.length)));
    } catch {
      remainingFailurePaths = undefined;
    }
  }
  const context: DiscoveryContext = {
    dbManager,
    retentionCutoffMs: options.retentionCutoffMs ?? 0,
    mode: options.mode ?? 'incremental',
    signal,
    filesSeen: 0,
    sessionsSkipped: 0,
    nonSessionSkipped: 0,
    expiredSkipped: 0,
    retainedFiles: false,
    sessionFileCount: 0,
    projectNames: new Set<string>(),
    rootProjectName: path.basename(path.resolve(sessionsDir)),
    errors: [],
    candidates: [],
    onFileSeen: options.onFileSeen,
    remainingFailurePaths,
  };

  let lastYieldAt = Date.now();
  const maybeYield = async (): Promise<void> => {
    throwIfAborted(signal);
    if (Date.now() - lastYieldAt < SESSION_DISCOVERY_YIELD_MS) return;
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    lastYieldAt = Date.now();
    throwIfAborted(signal);
  };

  throwIfAborted(signal);
  const files = await discoverPaths(sessionsDir, options, signal, (message) => context.errors.push(message));
  for (const { file, priority } of files) {
    await inspectDiscoveredFile(context, file, priority, maybeYield);
  }

  sortSessionCandidatesNewestFirst(context.candidates);
  return {
    candidates: context.candidates,
    filesSeen: context.filesSeen,
    sessionsSkipped: context.sessionsSkipped,
    nonSessionSkipped: context.nonSessionSkipped,
    expiredSkipped: context.expiredSkipped,
    sessionFileCount: context.sessionFileCount,
    projectCount: context.projectNames.size,
    retainedFiles: context.retainedFiles,
    errors: context.errors,
    missingFailurePaths: remainingFailurePaths ? [...remainingFailurePaths] : [],
  };
}
