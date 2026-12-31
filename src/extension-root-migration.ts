import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { AtomicLockCoordinator, type AtomicLockLease } from "./store/atomic-lock-coordinator.ts";
import { canonicalStoragePathSync } from "./store/canonical-storage-path.ts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { runAbortable } from "./effect/boundary.ts";
import { withTimeSeams } from "./effect/clock.ts";
import { measureLifecycle } from "./lifecycle-timing.ts";
import { openSqliteDatabase } from "./store/sqlite/index.ts";

const DATABASE_FILES = ["sessions.db", "sessions.db-wal", "sessions.db-shm"] as const;
const DATABASE_MIGRATION_PENDING_FILE = ".sessions-db-migration-pending";
const MIGRATION_TEMP_PREFIX = ".pi-hermes-migration-";
const MIGRATION_TEMP_PATTERN = /^\.pi-hermes-migration-(\d+)-[0-9a-fA-F-]{36}\.tmp$/;

export type DatabaseMigrationFailureCode =
  | "migration-in-progress"
  | "writer-active"
  | "concurrent-write"
  | "io-error"
  | "partial-generation"
  | "invalid-generation"
  | "rollback-incomplete"
  | "manual-recovery";

export interface DatabaseMigrationFailure {
  name: string;
  source: string;
  target: string;
  message: string;
  code: DatabaseMigrationFailureCode;
  retryable: boolean;
}

export interface ExtensionRootMigrationResult {
  moved: number;
  merged: number;
  skipped: number;
  warnings: string[];
  criticalFailures: DatabaseMigrationFailure[];
}

export interface ExtensionRootMigrationOptions {
  moveFile?: (source: string, target: string) => Promise<void>;
  publishDatabaseFile?: (source: string, target: string) => Promise<void>;
  retireDatabaseFile?: (source: string, target: string) => Promise<void>;
  backupDatabase?: (source: string, staged: string, onProgress?: () => void) => Promise<void>;
  onDatabaseBackupProgress?: () => void;
  signal?: AbortSignal;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  copyFile?: (source: string, destination: string) => Promise<void>;
  renameFile?: (source: string, destination: string) => Promise<void>;
  linkFile?: (source: string, destination: string) => Promise<void>;
  restoreDatabaseFile?: (held: string, source: string) => Promise<void>;
}

const MIGRATION_LOCK_WAIT_MS = 5000;
const MIGRATION_LOCK_POLL_MS = 50;
const MIGRATION_CLEANUP_BUDGET_MS = 2000;

class MigrationLeaseTimeout extends Data.TaggedError("MigrationLeaseTimeout")<{
  message: string;
}> {}

class MigrationCleanupTimeout extends Data.TaggedError("MigrationCleanupTimeout")<{
  message: string;
}> {}

function migrationTempPath(directory: string): string {
  return path.join(directory, `${MIGRATION_TEMP_PREFIX}${process.pid}-${randomUUID()}.tmp`);
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function cleanAbandonedMigrationTemps(directory: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const match = MIGRATION_TEMP_PATTERN.exec(name);
    if (!match || processIsAlive(Number(match[1]))) continue;
    try {
      await fs.unlink(path.join(directory, name));
    } catch {
      // Best effort: a live owner keeps its temporary; a locked one retries later.
    }
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error("Memory operation aborted");
}

function isUnsupportedHardLink(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS";
}
// Windows refuses to rename a file that still has an open handle, so the SQLite
// connection behind the write lock has to be closed before the generation moves
// there. POSIX renames an open file, which lets that lock stay held through the
// move and keep a concurrent writer out.
const CLOSE_HANDLES_BEFORE_GENERATION_MOVE = process.platform === "win32";

export function isDatabaseMigrationPending(legacyRoot: string, targetRoot: string): boolean {
  return existsSync(path.join(targetRoot, DATABASE_MIGRATION_PENDING_FILE))
    || (existsSync(path.join(legacyRoot, "sessions.db")) && !existsSync(path.join(targetRoot, "sessions.db")));
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function pathEntryExists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function databaseFilesAt(root: string): Promise<string[]> {
  const names: string[] = [];
  for (const name of DATABASE_FILES) {
    if (await pathEntryExists(path.join(root, name))) names.push(name);
  }
  return names;
}

/**
 * Identity of each generation file that a concurrent commit would change. The
 * shared-memory file is excluded: any reader attaching to the database touches
 * it, which is not evidence of a write.
 */
async function generationFingerprints(root: string): Promise<Map<string, string>> {
  const fingerprints = new Map<string, string>();
  for (const name of await databaseFilesAt(root)) {
    if (name === "sessions.db-shm") continue;
    try {
      const stat = await fs.stat(path.join(root, name));
      fingerprints.set(name, `${stat.size}:${stat.mtimeMs}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return fingerprints;
}

/**
 * Windows has to close its write lock before the generation moves, which opens
 * the window that lock was holding: another process can commit to the legacy
 * generation after the snapshot was staged. On POSIX that commit would be moved
 * into the retirement directory and deleted along with it while the published
 * snapshot is older, and the migration would still report success. Refuse to
 * publish in that case so the rollback restores the source for a retry.
 */
async function assertGenerationUnmoved(
  fingerprints: Map<string, string>,
  legacyRoot: string,
  retirementDir: string,
): Promise<void> {
  const recreated = await databaseFilesAt(legacyRoot);
  const moved = await generationFingerprints(retirementDir);
  const touched: string[] = [];
  for (const [name, fingerprint] of moved) {
    if (fingerprints.get(name) !== fingerprint) touched.push(name);
  }
  for (const name of fingerprints.keys()) {
    if (!moved.has(name)) touched.push(name);
  }
  if (recreated.length === 0 && touched.length === 0) return;

  const names = [...new Set([...recreated, ...touched])].join(", ");
  throw new Error(
    `a concurrent write reached the legacy SQLite generation (${names}) while it was being retired; the migration was rolled back`,
  );
}

async function moveFileSafe(
  source: string,
  target: string,
  options: ExtensionRootMigrationOptions = {},
): Promise<void> {
  const targetDir = path.dirname(target);
  await fs.mkdir(targetDir, { recursive: true });

  try {
    await (options.renameFile ?? fs.rename)(source, target);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "EXDEV") throw error;
  }

  throwIfAborted(options.signal);
  const temp = migrationTempPath(targetDir);
  try {
    if (options.copyFile) await options.copyFile(source, temp);
    else await fs.copyFile(source, temp);
    throwIfAborted(options.signal);

    const link = options.linkFile ?? fs.link;
    let publishedByRename = false;
    try {
      await link(temp, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        await fs.unlink(temp).catch(() => {});
        return;
      }
      if (!isUnsupportedHardLink(error)) throw error;
      if (await pathEntryExists(target)) {
        await fs.unlink(temp).catch(() => {});
        return;
      }
      await (options.renameFile ?? fs.rename)(temp, target);
      publishedByRename = true;
    }
    if (!publishedByRename) await fs.unlink(temp).catch(() => {});
    throwIfAborted(options.signal);
    await fs.unlink(source);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

async function stageDatabaseSnapshot(
  source: string,
  staged: string,
  onProgress?: () => void,
): Promise<void> {
  const sourceDb = openSqliteDatabase(source, { readonly: true, fileMustExist: true });
  try {
    await sourceDb.backup(staged, {
      progress: () => {
        onProgress?.();
        return 64;
      },
    });
  } finally {
    sourceDb.close();
  }

  const stagedDb = openSqliteDatabase(staged, { fileMustExist: true });
  try {
    stagedDb.pragma("journal_mode = DELETE");
    const check = stagedDb.pragma("integrity_check", { simple: true });
    if (check !== "ok") throw new Error(`staged SQLite snapshot failed integrity_check: ${String(check)}`);
  } finally {
    stagedDb.close();
  }
}

async function hasSqliteHeader(filePath: string): Promise<boolean> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, 16, 0);
    return bytesRead === 16 && buffer.toString("utf8") === "SQLite format 3\u0000";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function isDatabaseCorruption(error: unknown): boolean {
  const code = typeof error === "object" && error && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
  if (code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") return true;
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return message.includes("database disk image is malformed")
    || message.includes("file is not a database")
    || message.includes("database schema is corrupt")
    || message.includes("malformed database schema")
    || message.includes("failed integrity_check");
}

const acquireMigrationLease = Effect.fn("migration.acquireLease")(function* (
  legacyRoot: string,
  targetRoot: string,
  signal?: AbortSignal,
) {
  const coordinator = AtomicLockCoordinator.shared(path.join(targetRoot, ".pi-hermes-locks.sqlite"));
  const sourceIdentity = canonicalStoragePathSync(path.join(legacyRoot, "sessions.db"));
  const targetIdentity = canonicalStoragePathSync(path.join(targetRoot, "sessions.db"));
  const key = `extension-root-migration:${sourceIdentity}:${targetIdentity}`;
  const waited = yield* Effect.gen(function* () {
    while (true) {
      yield* Effect.sync(() => throwIfAborted(signal));
      const lease = coordinator.tryAcquire(key, { staleMs: 300_000 });
      if (lease) return lease;
      yield* Effect.sleep(MIGRATION_LOCK_POLL_MS);
    }
  }).pipe(Effect.timeoutOption(MIGRATION_LOCK_WAIT_MS));
  if (waited._tag === "None") {
    return yield* Effect.fail(new MigrationLeaseTimeout({
      message: `SQLite extension-root migration already in progress for ${targetIdentity}`,
    }));
  }
  return waited.value;
});

class DatabaseGenerationMoveError extends Error {
  constructor(message: string, readonly moved: string[], options: { cause: unknown }) {
    super(message, options);
  }
}

async function moveDatabaseGeneration(
  names: string[],
  sourceRoot: string,
  holdingRoot: string,
  move: (source: string, target: string) => Promise<void>,
): Promise<string[]> {
  const moved: string[] = [];
  await fs.mkdir(holdingRoot, { mode: 0o700 });
  const orderedNames = [...names].sort((left, right) => Number(left === "sessions.db") - Number(right === "sessions.db"));
  try {
    for (const name of orderedNames) {
      const source = path.join(sourceRoot, name);
      const target = path.join(holdingRoot, name);
      try {
        await move(source, target);
        moved.push(name);
      } catch (error) {
        if (await pathEntryExists(target)) moved.push(name);
        throw error;
      }
    }
    return moved;
  } catch (error) {
    throw new DatabaseGenerationMoveError(
      error instanceof Error ? error.message : String(error),
      moved,
      { cause: error },
    );
  }
}

async function restoreDatabaseGeneration(
  names: string[],
  holdingRoot: string,
  sourceRoot: string,
  restore?: (held: string, source: string) => Promise<void>,
  budget?: { now: () => number; deadline: number },
): Promise<string[]> {
  const failures: string[] = [];
  for (const name of [...names].reverse()) {
    const held = path.join(holdingRoot, name);
    const source = path.join(sourceRoot, name);
    if (!await pathEntryExists(held)) continue;
    if (budget && budget.now() >= budget.deadline) {
      failures.push(`${name}: cleanup deadline exceeded`);
      continue;
    }
    try {
      if (restore) {
        await restore(held, source);
      } else {
        await fs.link(held, source);
        await fs.unlink(held);
      }
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return failures;
}

interface FileIdentity {
  dev: number;
  ino: number;
}

async function fileIdentity(filePath: string): Promise<FileIdentity> {
  const stat = await fs.lstat(filePath);
  return { dev: stat.dev, ino: stat.ino };
}

async function unlinkIfOwned(filePath: string, identity: FileIdentity): Promise<void> {
  try {
    const current = await fileIdentity(filePath);
    if (current.dev === identity.dev && current.ino === identity.ino) await fs.unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function stageDatabaseSymlink(source: string, staged: string): Promise<void> {
  const before = await fs.readlink(source);
  await fs.symlink(path.resolve(path.dirname(source), before), staged);
  const after = await fs.readlink(source);
  if (before !== after) throw new Error("sessions.db symlink changed while staging");
}

async function moveDirContents(
  sourceDir: string,
  targetDir: string,
  result: ExtensionRootMigrationResult,
  moveFile: (source: string, target: string) => Promise<void>,
  relativeDir = "",
  options: ExtensionRootMigrationOptions = {},
): Promise<void> {
  throwIfAborted(options.signal);
  await fs.mkdir(targetDir, { recursive: true });
  await cleanAbandonedMigrationTemps(targetDir);

  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    throwIfAborted(options.signal);
    if (MIGRATION_TEMP_PATTERN.test(entry.name)) continue;
    if (!relativeDir && DATABASE_FILES.includes(entry.name as typeof DATABASE_FILES[number])) {
      continue;
    }
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);

    if (!await pathExists(targetPath)) {
      try {
        await moveFile(sourcePath, targetPath);
        result.moved++;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.warnings.push(`${sourcePath}: ${message}`);
      }
      continue;
    }

    if (entry.isDirectory()) {
      await moveDirContents(
        sourcePath,
        targetPath,
        result,
        moveFile,
        path.join(relativeDir, entry.name),
        options,
      );
      result.merged++;
      try {
        const remaining = await fs.readdir(sourcePath);
        if (remaining.length === 0) await fs.rmdir(sourcePath);
      } catch {
        // best effort
      }
      continue;
    }

    result.skipped++;
  }
}

async function publishDatabaseFile(source: string, target: string): Promise<void> {
  if ((await fs.lstat(source)).isSymbolicLink()) {
    await fs.symlink(await fs.readlink(source), target);
    return;
  }
  await fs.link(source, target);
}

interface PublishedIdentity {
  name: string;
  dev?: number;
  ino?: number;
  linkTarget?: string;
}

interface MigrationManifest {
  version: 1;
  runId: string;
  staging: string;
  retirement: string;
  expected: string[];
  published: PublishedIdentity[];
}

function parseManifest(raw: string): MigrationManifest | null {
  try {
    const value = JSON.parse(raw) as Partial<MigrationManifest>;
    if (value.version !== 1 || typeof value.runId !== "string") return null;
    if (typeof value.staging !== "string" || path.basename(value.staging) !== value.staging
      || !value.staging.startsWith(".sessions-db-migration-")) return null;
    if (typeof value.retirement !== "string" || path.basename(value.retirement) !== value.retirement
      || !value.retirement.startsWith(".sessions-db-retirement-")) return null;
    if (!Array.isArray(value.expected) || !Array.isArray(value.published)) return null;
    if (!value.expected.every((name) => DATABASE_FILES.includes(name as typeof DATABASE_FILES[number]))) return null;
    if (!value.published.every((entry) => entry && typeof entry.name === "string"
      && DATABASE_FILES.includes(entry.name as typeof DATABASE_FILES[number]))) return null;
    return value as MigrationManifest;
  } catch {
    return null;
  }
}

async function writeManifest(marker: string, manifest: MigrationManifest): Promise<void> {
  const temp = `${marker}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(manifest), { mode: 0o600 });
  try {
    await fs.rename(temp, marker);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

async function publishedIdentityMatches(filePath: string, entry: PublishedIdentity): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) return entry.linkTarget !== undefined && await fs.readlink(filePath) === entry.linkTarget;
    return entry.dev !== undefined && entry.ino !== undefined && stat.dev === entry.dev && stat.ino === entry.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function failMigration(
  result: ExtensionRootMigrationResult,
  legacyRoot: string,
  targetRoot: string,
  message: string,
  code: DatabaseMigrationFailureCode,
  retryable: boolean,
): void {
  const source = path.join(legacyRoot, "sessions.db");
  result.warnings.push(`${source}: ${message}`);
  result.criticalFailures.push({
    name: "sessions.db",
    source,
    target: path.join(targetRoot, "sessions.db"),
    message,
    code,
    retryable,
  });
}

function classifyDatabaseFailure(
  message: string,
  context: { destinationPreserved: boolean; restoreFailures: string[]; restoreBlocked: boolean },
): { code: DatabaseMigrationFailureCode; retryable: boolean } {
  if (message.includes("concurrent write reached the legacy SQLite generation")) {
    return { code: "concurrent-write", retryable: true };
  }
  if (message.includes("still has the legacy SQLite generation open")) {
    return { code: "writer-active", retryable: true };
  }
  if (message.includes("symlinked sessions.db cannot be combined")) {
    return { code: "invalid-generation", retryable: true };
  }
  if (context.destinationPreserved || context.restoreBlocked) {
    return { code: "manual-recovery", retryable: false };
  }
  if (context.restoreFailures.length > 0) {
    return { code: "rollback-incomplete", retryable: true };
  }
  return { code: "io-error", retryable: true };
}

async function restoreOneDatabaseFile(
  held: string,
  source: string,
  options: ExtensionRootMigrationOptions,
): Promise<void> {
  if (options.restoreDatabaseFile) {
    await options.restoreDatabaseFile(held, source);
    return;
  }
  await fs.link(held, source);
  await fs.unlink(held);
}

interface RecoveryResult {
  status: "recovered" | "finalized" | "failed";
  message?: string;
  code?: DatabaseMigrationFailureCode;
  retryable?: boolean;
}

async function recoverInterruptedMigration(
  legacyRoot: string,
  targetRoot: string,
  marker: string,
  manifest: MigrationManifest,
  options: ExtensionRootMigrationOptions,
): Promise<RecoveryResult> {
  const stagingDir = path.join(targetRoot, manifest.staging);
  const retirementDir = path.join(legacyRoot, manifest.retirement);
  const targetNames = await databaseFilesAt(targetRoot);
  const sourceNames = await databaseFilesAt(legacyRoot);
  const retiredNames = await databaseFilesAt(retirementDir);
  const manifestNames = new Set(manifest.published.map((entry) => entry.name));
  let unownedTarget = targetNames.some((name) => !manifestNames.has(name)
    || manifest.published.filter((entry) => entry.name === name).length !== 1);

  const ownedTargetFiles: string[] = [];
  for (const entry of manifest.published) {
    const target = path.join(targetRoot, entry.name);
    if (!await pathEntryExists(target)) continue;
    if (await publishedIdentityMatches(target, entry)) ownedTargetFiles.push(target);
    else unownedTarget = true;
  }

  const destinationComplete = !unownedTarget
    && manifest.expected.every((name) => targetNames.includes(name));
  if (destinationComplete && sourceNames.length === 0) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(retirementDir, { recursive: true, force: true }).catch(() => {});
    await fs.unlink(marker).catch(() => {});
    return { status: "finalized" };
  }
  if (destinationComplete) {
    return {
      status: "failed",
      message: "a completed destination SQLite generation conflicts with a recreated legacy generation; the destination and recovery artifacts were preserved",
      code: "manual-recovery",
      retryable: false,
    };
  }

  if (unownedTarget) {
    return {
      status: "failed",
      message: "an unowned destination SQLite generation conflicts with the interrupted migration; recovery artifacts preserved",
      code: "manual-recovery",
      retryable: false,
    };
  }

  const alreadyRestored: string[] = [];
  const blockedLegacyFiles: string[] = [];
  for (const name of retiredNames) {
    const held = path.join(retirementDir, name);
    const source = path.join(legacyRoot, name);
    if (!await pathEntryExists(source)) continue;
    try {
      const heldStat = await fs.lstat(held);
      const sourceStat = await fs.lstat(source);
      if (heldStat.dev === sourceStat.dev && heldStat.ino === sourceStat.ino) alreadyRestored.push(name);
      else blockedLegacyFiles.push(source);
    } catch {
      blockedLegacyFiles.push(source);
    }
  }

  if (blockedLegacyFiles.length > 0) {
    return {
      status: "failed",
      message: `an unowned legacy SQLite generation occupies ${blockedLegacyFiles.join(", ")}; recovery artifacts preserved at ${retirementDir}`,
      code: "manual-recovery",
      retryable: false,
    };
  }

  for (const target of ownedTargetFiles) {
    await fs.unlink(target).catch(() => {});
  }
  for (const name of alreadyRestored) {
    await fs.unlink(path.join(retirementDir, name)).catch(() => {});
  }

  const restoreFailures: string[] = [];
  for (const name of retiredNames) {
    if (alreadyRestored.includes(name)) continue;
    const held = path.join(retirementDir, name);
    const source = path.join(legacyRoot, name);
    if (!await pathEntryExists(held)) continue;
    try {
      await restoreOneDatabaseFile(held, source, options);
    } catch (error) {
      restoreFailures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (restoreFailures.length > 0) {
    return {
      status: "failed",
      message: `restoring the interrupted legacy SQLite generation failed (${restoreFailures.join("; ")}); recovery artifacts preserved at ${retirementDir}`,
      code: "rollback-incomplete",
      retryable: true,
    };
  }

  await fs.rm(retirementDir, { recursive: true, force: true }).catch(() => {});
  await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  await fs.unlink(marker).catch(() => {});
  return { status: "recovered" };
}

async function migrateDatabaseGeneration(
  legacyRoot: string,
  targetRoot: string,
  result: ExtensionRootMigrationResult,
  publish: (source: string, target: string) => Promise<void>,
  retire: (source: string, target: string) => Promise<void>,
  backup: (source: string, staged: string, onProgress?: () => void) => Promise<void>,
  onBackupProgress?: () => void,
  options: ExtensionRootMigrationOptions = {},
): Promise<void> {
  const seams = {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.setTimeoutFn === undefined ? {} : { setTimeoutFn: options.setTimeoutFn }),
    ...(options.clearTimeoutFn === undefined ? {} : { clearTimeoutFn: options.clearTimeoutFn }),
  };
  try {
    await runAbortable(withTimeSeams(Effect.acquireUseRelease(
      acquireMigrationLease(legacyRoot, targetRoot, options.signal),
      () => Effect.tryPromise({
        try: async () => {
          throwIfAborted(options.signal);
          await migrateDatabaseGenerationLocked(
            legacyRoot, targetRoot, result, publish, retire, backup, onBackupProgress, options,
          );
        },
        catch: (error) => error,
      }),
      (lease) => Effect.sync(() => lease.release()),
    ), seams));
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    if (error instanceof MigrationLeaseTimeout) {
      failMigration(result, legacyRoot, targetRoot, error.message, "migration-in-progress", true);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    failMigration(result, legacyRoot, targetRoot, message, "io-error", true);
  }
}

async function migrateDatabaseGenerationLocked(
  legacyRoot: string,
  targetRoot: string,
  result: ExtensionRootMigrationResult,
  publish: (source: string, target: string) => Promise<void>,
  retire: (source: string, target: string) => Promise<void>,
  backup: (source: string, staged: string, onProgress?: () => void) => Promise<void>,
  onBackupProgress: (() => void) | undefined,
  options: ExtensionRootMigrationOptions,
): Promise<void> {
  const pendingMarker = path.join(targetRoot, DATABASE_MIGRATION_PENDING_FILE);
  const hadPendingMarker = await pathEntryExists(pendingMarker);
  if (hadPendingMarker) {
    const rawMarker = await fs.readFile(pendingMarker, "utf-8").catch(() => "");
    const manifest = parseManifest(rawMarker);
    if (manifest) {
      const recovery = await recoverInterruptedMigration(legacyRoot, targetRoot, pendingMarker, manifest, options);
      if (recovery.status === "failed") {
        failMigration(
          result, legacyRoot, targetRoot,
          recovery.message ?? "interrupted migration recovery failed",
          recovery.code ?? "manual-recovery",
          recovery.retryable ?? false,
        );
        return;
      }
      if (recovery.status === "finalized") return;
    }
  }

  const sourceNames = await databaseFilesAt(legacyRoot);
  const targetNames = await databaseFilesAt(targetRoot);
  if (sourceNames.length === 0) {
    if (!hadPendingMarker) return;
    if (targetNames.includes("sessions.db")) {
      await fs.unlink(pendingMarker);
      return;
    }
    const retirementDirs = (await fs.readdir(legacyRoot))
      .filter((name) => name.startsWith(".sessions-db-retirement-"));
    const message = retirementDirs.length > 0
      ? `an interrupted migration preserved recovery artifacts at ${retirementDirs.map((name) => path.join(legacyRoot, name)).join(", ")}`
      : "an interrupted migration has no complete source or destination SQLite generation";
    failMigration(result, legacyRoot, targetRoot, message, "manual-recovery", false);
    return;
  }

  if (targetNames.includes("sessions.db")) {
    if (hadPendingMarker) {
      const message = "an incomplete migration left both legacy and destination SQLite generations; manual recovery is required";
      failMigration(result, legacyRoot, targetRoot, message, "manual-recovery", false);
      return;
    }
    result.skipped += sourceNames.length;
    return;
  }

  if (!sourceNames.includes("sessions.db") || targetNames.length > 0) {
    const message = targetNames.length > 0
      ? `destination contains a partial SQLite generation: ${targetNames.join(", ")}`
      : "legacy SQLite sidecars exist without sessions.db";
    failMigration(result, legacyRoot, targetRoot, message, "partial-generation", true);
    return;
  }

  await fs.mkdir(targetRoot, { recursive: true });
  const runId = randomUUID();
  const stagingDir = path.join(targetRoot, `.sessions-db-migration-${runId}`);
  const retirementDir = path.join(legacyRoot, `.sessions-db-retirement-${runId}`);
  const manifest: MigrationManifest = {
    version: 1,
    runId,
    staging: path.basename(stagingDir),
    retirement: path.basename(retirementDir),
    expected: ["sessions.db"],
    published: [],
  };
  const published = new Map<string, FileIdentity>();
  let retired: string[] = [];
  let preserveRetirement = false;
  let keepPendingMarker = false;
  let writeLock: {
    pragma: (query: string) => unknown;
    exec: (sql: string) => void;
    close: () => void;
  } | null = null;
  let corruptGeneration = false;
  let generationNames = sourceNames;
  let abortError: unknown;
  const releaseWriteLock = (): void => {
    if (!writeLock) return;
    const lock = writeLock;
    writeLock = null;
    try { lock.close(); } catch {}
  };
  try {
    await writeManifest(pendingMarker, manifest);
    await fs.mkdir(stagingDir, { mode: 0o700 });
    const source = path.join(legacyRoot, "sessions.db");
    const staged = path.join(stagingDir, "sessions.db");
    const sourceState = await fs.lstat(source);
    if (sourceState.isFile() && !await hasSqliteHeader(source)) {
      corruptGeneration = true;
    } else {
      try {
        writeLock = openSqliteDatabase(source, { fileMustExist: true, timeout: 0 });
        writeLock.pragma("busy_timeout = 0");
        writeLock.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if (!isDatabaseCorruption(error)) throw error;
        if (writeLock) {
          try { writeLock.close(); } catch {}
          writeLock = null;
        }
        corruptGeneration = true;
      }
    }
    generationNames = await databaseFilesAt(legacyRoot);

    if (sourceState.isSymbolicLink()) {
      if (sourceNames.length !== 1) {
        throw new Error("symlinked sessions.db cannot be combined with legacy SQLite sidecars");
      }
      await stageDatabaseSymlink(source, staged);
      corruptGeneration = false;
    } else if (sourceState.isFile()) {
      if (!corruptGeneration) {
        try {
          await backup(source, staged, onBackupProgress);
        } catch (error) {
          if (!isDatabaseCorruption(error)) throw error;
          corruptGeneration = true;
          try { await fs.unlink(staged); } catch {}
        }
        throwIfAborted(options.signal);
      }
      if (corruptGeneration) {
        releaseWriteLock();
        generationNames = await databaseFilesAt(legacyRoot);
        try {
          retired = await moveDatabaseGeneration(generationNames, legacyRoot, retirementDir, retire);
        } catch (error) {
          if (error instanceof DatabaseGenerationMoveError) retired = error.moved;
          throw error;
        }
        manifest.expected = [...generationNames];
        manifest.published = [];
        for (const name of generationNames) {
          const heldPath = path.join(retirementDir, name);
          const stat = await fs.lstat(heldPath);
          manifest.published.push({ name, ...(stat.isSymbolicLink()
            ? { linkTarget: await fs.readlink(heldPath) }
            : { dev: stat.dev, ino: stat.ino }) });
        }
        await writeManifest(pendingMarker, manifest);
        for (const name of retired) {
          const target = path.join(targetRoot, name);
          await publish(path.join(retirementDir, name), target);
          published.set(target, await fileIdentity(target));
        }
      }
    } else {
      throw new Error("sessions.db is not a regular file or symlink");
    }

    if (!corruptGeneration) {
      let snapshotFingerprints: Map<string, string> | null = null;
      if (CLOSE_HANDLES_BEFORE_GENERATION_MOVE) {
        releaseWriteLock();
        generationNames = await databaseFilesAt(legacyRoot);
        if (generationNames.includes("sessions.db-wal")) {
          throw new Error(
            "another process still has the legacy SQLite generation open; the migration was left pending so it can be retried after that process exits",
          );
        }
        snapshotFingerprints = await generationFingerprints(legacyRoot);
      }
      const stagedLinkTarget = (await fs.lstat(staged)).isSymbolicLink() ? await fs.readlink(staged) : undefined;
      manifest.expected = ["sessions.db"];
      if (stagedLinkTarget !== undefined) {
        manifest.published = [{ name: "sessions.db", linkTarget: stagedLinkTarget }];
      } else {
        const stagedIdentity = await fileIdentity(staged);
        manifest.published = [{ name: "sessions.db", dev: stagedIdentity.dev, ino: stagedIdentity.ino }];
      }
      await writeManifest(pendingMarker, manifest);
      try {
        retired = await moveDatabaseGeneration(generationNames, legacyRoot, retirementDir, retire);
      } catch (error) {
        if (error instanceof DatabaseGenerationMoveError) retired = error.moved;
        throw error;
      }
      throwIfAborted(options.signal);
      if (snapshotFingerprints) {
        await assertGenerationUnmoved(snapshotFingerprints, legacyRoot, retirementDir);
      } else if (writeLock) {
        try {
          writeLock.exec("COMMIT");
        } catch {
          // Cleanup only: the generation is already out of legacyRoot.
        }
      }
      const target = path.join(targetRoot, "sessions.db");
      await publish(staged, target);
      published.set(target, await fileIdentity(target));
    }

    result.moved += retired.length;
  } catch (error) {
    for (const [target, identity] of [...published.entries()].reverse()) {
      try { await unlinkIfOwned(target, identity); } catch {}
    }
    let restoreBlocked = false;
    for (const name of retired) {
      const held = path.join(retirementDir, name);
      const source = path.join(legacyRoot, name);
      if (await pathEntryExists(held) && await pathEntryExists(source)) {
        try {
          const heldStat = await fs.lstat(held);
          const sourceStat = await fs.lstat(source);
          if (heldStat.dev !== sourceStat.dev || heldStat.ino !== sourceStat.ino) restoreBlocked = true;
        } catch {
          restoreBlocked = true;
        }
      }
    }
    let restoreFailures: string[] = [];
    if (retired.length > 0 && !restoreBlocked) {
      const now = options.now ?? Date.now;
      restoreFailures = await restoreDatabaseGeneration(
        retired,
        retirementDir,
        legacyRoot,
        options.restoreDatabaseFile,
        { now, deadline: now() + MIGRATION_CLEANUP_BUDGET_MS },
      );
      preserveRetirement = restoreFailures.length > 0;
      keepPendingMarker = preserveRetirement;
    }
    if (restoreBlocked) {
      preserveRetirement = true;
      keepPendingMarker = true;
    }
    const destinationPreserved = await pathEntryExists(path.join(targetRoot, "sessions.db"));
    if (destinationPreserved) keepPendingMarker = true;
    if (restoreBlocked) preserveRetirement = true;
    if (writeLock) {
      try { writeLock.exec("ROLLBACK"); } catch {}
    }
    const baseMessage = error instanceof Error ? error.message : String(error);
    let message = restoreFailures.length > 0
      ? `${baseMessage}; recovery artifacts preserved at ${retirementDir} (${restoreFailures.join("; ")})`
      : restoreBlocked
        ? `${baseMessage}; recovery artifacts preserved at ${retirementDir}`
        : baseMessage;
    if (destinationPreserved) {
      message += `; an unowned destination generation was preserved at ${path.join(targetRoot, "sessions.db")}`;
    }
    if (options.signal?.aborted) {
      abortError = error;
    } else {
      const classification = classifyDatabaseFailure(message, {
        destinationPreserved,
        restoreFailures,
        restoreBlocked,
      });
      failMigration(result, legacyRoot, targetRoot, message, classification.code, classification.retryable);
    }
  } finally {
    if (writeLock) {
      try { writeLock.close(); } catch {}
    }
    try { await fs.rm(stagingDir, { recursive: true, force: true }); } catch {}
    if (!preserveRetirement) {
      try { await fs.rm(retirementDir, { recursive: true, force: true }); } catch {}
    }
    if (!keepPendingMarker) {
      try { await fs.unlink(pendingMarker); } catch {}
    }
  }
  if (abortError !== undefined) throw abortError;
}

/**
 * Move legacy extension assets from ~/.pi/agent/memory into
 * ~/.pi/agent/pi-hermes-memory. Existing destination files win.
 */
export async function migrateExtensionRoot(
  legacyRoot: string,
  targetRoot: string,
  options: ExtensionRootMigrationOptions = {},
): Promise<ExtensionRootMigrationResult> {
  const result: ExtensionRootMigrationResult = {
    moved: 0,
    merged: 0,
    skipped: 0,
    warnings: [],
    criticalFailures: [],
  };

  if (path.resolve(legacyRoot) === path.resolve(targetRoot)) return result;
  if (!existsSync(legacyRoot)) return result;

  await fs.mkdir(targetRoot, { recursive: true });
  const hasDatabaseWork = existsSync(path.join(targetRoot, DATABASE_MIGRATION_PENDING_FILE))
    || (await databaseFilesAt(legacyRoot)).length > 0
    || (await databaseFilesAt(targetRoot)).length > 0;
  if (hasDatabaseWork) {
    const progress = () => {
      options.onDatabaseBackupProgress?.();
      throwIfAborted(options.signal);
    };
    await measureLifecycle("migration.database", () => migrateDatabaseGeneration(
      legacyRoot,
      targetRoot,
      result,
      options.publishDatabaseFile ?? options.moveFile ?? publishDatabaseFile,
      options.retireDatabaseFile ?? ((source, target) => moveFileSafe(source, target, options)),
      options.backupDatabase ?? stageDatabaseSnapshot,
      progress,
      options,
    ));
    if (result.criticalFailures.some((failure) => failure.name === "sessions.db")) return result;
  }
  const moveFile = options.moveFile ?? ((source: string, target: string) => moveFileSafe(source, target, options));
  await measureLifecycle("migration.files", async () => {
    await moveDirContents(legacyRoot, targetRoot, result, moveFile, "", options);
  });

  try {
    const remaining = await fs.readdir(legacyRoot);
    if (remaining.length === 0) {
      await fs.rmdir(legacyRoot);
    }
  } catch {
    // best effort
  }

  return result;
}
