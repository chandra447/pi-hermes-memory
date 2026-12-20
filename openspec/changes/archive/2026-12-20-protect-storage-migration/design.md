# Design: protect-storage-migration

## Context

Storage migration spans three synchronous/async seams:

- `src/extension-root-migration.ts` owns the cross-process migration lease, SQLite generation snapshot/retirement/publication, rollback, and ordinary legacy file moves.
- `src/project-memory-migration.ts` copies or merges legacy project `MEMORY.md` files synchronously during startup/first-use.
- `src/handlers/sync-markdown-memories.ts` reconciles Markdown files into SQLite under Markdown mutation locks, and hosts the startup `migrateThenSyncMarkdownMemories` call and `/memory-sync-markdown`.

Today the migration lease polls with raw timers and manual release, ordinary moves use a non-atomic `copyFile` + `unlink` fallback on `EXDEV`, project writes overwrite the destination in place, a terminated database migration can leave partially retired or partially published files that the next run refuses to resolve, and sync catches write failures as warnings but lets read/lock failures escape. Failures have no retry classification.

## Goals

- Make every migration lock scoped and every interrupted move, publication, rollback and failed sync safe to retry without user cleanup.
- Expose typed, machine-checkable outcomes while preserving every existing success result, counter, warning string and message prefix.
- Keep synchronous code synchronous, keep lazy startup I/O-free, add no runtime dependencies, and use existing `effect/*` subpath imports and `PI_TIMING` helpers only.
- Bound every added wait/retry and prove the bound with a test.

## Non-goals

- Changing storage locations, SQLite schema, Markdown/project file formats, merge order, fingerprint format, or orphan pruning.
- Changing the shared `AtomicLockCoordinator`, `withMarkdownMutationLock`, or `DatabaseManager` recovery manager.
- Treating FTS5 degradation differently: it stays a warning/degraded result, not a thrown sync failure.
- Removing retained legacy project directories (they remain backups).

## Module design

### 1. `extension-root-migration.ts`

#### Effect-scoped lease

- Move lease acquisition into an Effect program: `Clock.currentTimeMillis`/`Effect.sleep` (through the injected `TimeSeams` from `src/effect/clock.ts`) bound the wait to one 5000 ms deadline. Remove raw `setTimeout` and polling with `Date.now` from this module (the existing 50 ms poll interval remains via `Effect.sleep`).
- Acquire with `Effect.acquireUseRelease`/scoped `acquireRelease`; release is a synchronous finalizer calling `lease.release()` so success, failure, interruption and runtime shutdown all release exactly once. Bound the acquired scope to the database generation/recovery work only; never hold it while moving ordinary legacy files.
- Add optional `signal`, `now`, `setTimeoutFn`, and `clearTimeoutFn` to `ExtensionRootMigrationOptions`; run the program through `runAbortable(program, options.signal)` with `withTimeSeams`. Existing options and exports remain unchanged.
- Preflight database presence before acquiring the lease: if neither root has a database generation, no pending marker exists, and no manifest-recorded retirement exists, skip the database migration path entirely (no lease database, no lock). This preserves file-only migrations and avoids new startup I/O.
- Check the abort signal only between atomic filesystem steps and in backup progress; do not interrupt a filesystem rename/link half-way. The finalizer performs rollback/cleanup before releasing the lease.

#### Typed outcomes

Extend each `criticalFailures` entry additively:

```ts
type DatabaseMigrationFailureCode =
  | "migration-in-progress"
  | "writer-active"
  | "concurrent-write"
  | "io-error"
  | "partial-generation"
  | "invalid-generation"
  | "rollback-incomplete"
  | "manual-recovery";

interface DatabaseMigrationFailure {
  name: string; source: string; target: string; message: string;
  code: DatabaseMigrationFailureCode;
  retryable: boolean;
}
```

`retryable` is `true` for lock contention, active-writer conflicts, concurrent-write rejection, transient I/O failures, partial generations, invalid legacy generations after the external condition is fixed, and rollback failures whose legacy paths are free. `manual-recovery` (and any unowned-file conflict at a legacy or destination DB path) is `retryable: false`. Keep existing messages verbatim; add the classification fields only.

`migrateThenSyncMarkdownMemories` throws a `Data.TaggedError` carrying `failure`, `code`, `retryable` and message `sessions.db migration failed: <failure.message>` (existing prefix). It does not call `onMigrationSucceeded` or start sync on failure. Existing tests matching the prefix continue to pass.

#### Marker manifest and crash-safe ownership

The pending marker `.sessions-db-migration-pending` becomes an atomically written (temp + rename) versioned JSON manifest, e.g.:

```json
{
  "version": 1,
  "runId": "uuid",
  "staging": ".sessions-db-migration-uuid",
  "retirement": ".sessions-db-retirement-uuid",
  "expected": ["sessions.db", "sessions.db-wal"],
  "published": [
    { "name": "sessions.db", "dev": 123, "ino": 456 },
    { "name": "sessions.db-wal", "linkTarget": null }
  ]
}
```

- Record ownership identities **before** the matching publish: staged snapshot file identity for a valid DB; retirement raw file identity for corrupt generations; expected symlink target for symlinked DBs.
- Keep readers backward compatible: a non-JSON/old `pid:uuid` marker uses the existing conservative rules (finalize only when destination is complete and legacy is absent, otherwise manual recovery; do not delete unowned files).
- All recovery runs under the lease. Steps:
  1. Parse manifest (if present). Clean only recorded stale staging dirs and stale `.pi-hermes-migration-` temps owned by the prior attempt; never scan/delete arbitrary directories when no marker exists.
  2. Classify destination entries against `published` identities (`fileIdentity` / symlink target). Unowned destination entries are never removed.
  3. If destination is complete and legacy has no generation files: finalize — remove marker, staged and retirement artifacts; keep destination. If destination is complete and a legacy generation was recreated, preserve the destination and return `manual-recovery` instead of unlinking it.
  4. Preflight every retired filename against legacy before removing destination entries or restoring anything: an existing unowned legacy path blocks the whole restore and returns `manual-recovery`, so a retired WAL is never attached to a recreated legacy database.
  5. Otherwise remove migration-owned destination entries, then restore retirement files to legacy using no-overwrite restore (`link` + unlink of held copy), skipping identical already-restored entries after preflight.
  6. On successful restore, remove retirement/staging, keep the marker as pending boundary, and continue into a normal migration in the same lease attempt. On success remove marker last (cleanup order: staging, retirement, marker).
- In-run rollback preflights all retired paths before restoring any file and uses the same restore helper and ownership checks. A cleanup budget (2000 ms, checked through `Clock` before starting each file operation, never by abandoning dangling I/O) stops further restores; if it expires or fails while legacy paths are free, keep marker + retirement and return `rollback-incomplete` with `retryable: true`. Do not remove a destination file whose identity did not match this run's manifest.
- Add optional `restoreDatabaseFile` seam to options for failure/timeout tests; default is no-overwrite link + unlink held.

#### Atomic resumable legacy file moves

- Same-filesystem moves keep `rename` (atomic, no overwrite because callers check target absence first). SQLite header inspection propagates I/O errors other than `ENOENT` as retryable `io-error` migration failures instead of classifying the file as corrupt.
- Cross-device fallback: copy source to `.pi-hermes-migration-<uuid>.tmp` in the target directory, publish to the final target via `fs.link(temp, target)` (atomic no-overwrite), remove the temp, then unlink the source. If `target` already exists (EEXIST), treat as skip and remove temp; never overwrite. On any failure, remove temp and leave source; record warning.
- Temp names carry the creating PID: `.pi-hermes-migration-<pid>-<uuid>.tmp`; `.pi-hermes-migration-` is the shared prefix. Before moving/merging entries, a target directory removes only matching temporaries whose PID is no longer alive (`process.kill(pid, 0)` fails with `ESRCH`; `EPERM` counts as alive). A temporary owned by a live process is left untouched, protecting active sessions in this or another process; cleanup never follows symlinks and never deletes non-matching entries. Recursive merge remains resumable: moved files exist at target, remaining files still at source, retry skips existing targets and finishes the rest.
- Cross-device publication first uses `fs.link(temp, target)` (atomic, fails `EEXIST` without overwriting). On filesystems rejecting hard links (`EPERM`, `ENOTSUP`, `EOPNOTSUPP`, `ENOSYS`), if the destination is still absent it falls back to same-directory `fs.rename(temp, target)` (atomic move of the complete temp); if the destination exists or rename fails, it removes only its own temp, keeps the source intact and records a retryable warning. Same-filesystem moves keep using a direct `fs.rename(source, target)` with no temp.
- Optional `copyFile`, `renameFile`, `linkFile` seams for tests simulate partial copy, rename and unsupported hard-link behavior without exposing temp names.

#### Timing

Wrap the database phase and ordinary file phase separately with `measureLifecycle("migration.database", ...)` and `measureLifecycle("migration.files", ...)`; wrap only executed phases so no-op roots log nothing. Preserve result/error values. Labels are static; do not include paths or memory content in timing lines.

### 2. `project-memory-migration.ts`

- Keep the synchronous export and 1–2 argument calls compatible; add an optional third options object for test seams (`renameFile`, `unlinkFile`) only.
- Atomic write: `mkdirSync` the target dir, write a unique `.pi-hermes-migration-<pid>-<uuid>.tmp` file in that target directory with `writeFileSync` (same trimmed `§`-joined entries), then `renameSync(temp, targetFile)`; remove temp on any failure. Existing destination bytes stay unchanged on failure.
- Before reading/writing each scanned legacy project, best-effort remove only `.pi-hermes-migration-<pid>-<uuid>.tmp` files whose PID is no longer alive; a temporary owned by a live process in another session is preserved. Cleanup never follows symlinks and never deletes non-matching entries.
- Extend `ProjectMemoryMigrationResult` additively with `failures: Array<{ project, source, target, code: "read-failed" | "write-failed" | "rename-failed", retryable: true, message }>`; preserve `warnings` with existing `<name>: <message>` prefix and all counters. A failed project continues scanning others and leaves legacy untouched; retry re-runs only work still needed (merge deduplicates entries).
- Wrap the sweep with `measureLifecycleSync("project-migration.sweep", ...)`; disabled timing avoids clock/logging.

### 3. `handlers/sync-markdown-memories.ts`

#### Isolated, bounded, typed scope outcomes

Add to `BackfillCounters` (returned by `syncMarkdownMemoriesToSqlite` and `migrateThenSyncMarkdownMemories`):

```ts
interface MarkdownSyncFailure {
  scope: string; target: "memory" | "user" | "failure";
  project: string | null; file: string | null;
  code: "read-error" | "lock-error" | "reconcile-error";
  retryable: boolean; attempts: number; message: string;
}
```

- Each file/scope reconciliation is wrapped independently. The existing warning string `<basename>/<target>: <message>` is preserved for the final failure and FTS5 degraded warnings remain warnings.
- Inside `withMarkdownMutationLock`, read + reconcile run as one scoped attempt. A `read-error` or `reconcile-error` is retried once inside the same lock/attempt loop (maximum 2 attempts, no sleep on success, no delay added to successful scopes). A `lock-error` (including the 5000 ms mutation-lock wait timeout) is recorded with `attempts: 1` and is **not** retried inline, avoiding a second 5-second wait.
- Never add partial counters for a failed attempt; only add `inserted/existing/removed` after a successful result. Failed scopes leave SQLite transactions/fingerprints unchanged, so a later sync redoes only them and upserts de-duplicate.
- `scope`/`project`/`target` identify the affected file; failure `message` never includes entry content. Existing counters shape and values on success remain unchanged.

#### Command and startup behavior

- `/memory-sync-markdown` keeps its existing progress/success output when `failures` is empty. When `failures` is non-empty, notify with error severity: `❌ Markdown sync failed: <count> scope(s) failed — <first warning>; re-run /memory-sync-markdown to retry failed scopes.` Do not print the success completion text; successful scopes' rows remain (no rollback).
- Outer errors (e.g. scan/DB failure) keep the existing catch and `❌ Markdown sync failed: <message>` notification.
- `migrateThenSyncMarkdownMemories` keeps its existing success path and `onMigrationSucceeded` timing; on critical migration failure it rejects with the typed `sessions.db migration failed: ` error described above and never starts sync.
- `syncMarkdownMemoriesToSqlite` is wrapped with `measureLifecycle("sync.markdown", ...)`; success and error results preserved.

## Resource lifecycle

| Resource | Acquired by | Released on success | Released on failure | Released on interruption/shutdown |
|---|---|---|---|---|
| Migration cross-process lease | Scoped Effect acquire (5000 ms Clock deadline) | Finalizer calls `lease.release()` | Finalizer calls `lease.release()` after rollback | Finalizer calls `lease.release()`; signal checked between atomic steps |
| Legacy SQLite write lock connection | `openSqliteDatabase` around generation move | `COMMIT`/close in existing finally | `ROLLBACK`/close in existing finally | Closed by rollback/cleanup finalizer; close is sync |
| Staging dir `.sessions-db-migration-*` | Before staging snapshot | Removed in finally before marker | Removed in finally unless cleanup budget expires | Recorded in manifest; next attempt removes owned dir |
| Retirement dir `.sessions-db-retirement-*` | Before retirement move | Removed after publish and marker last | Preserved if restoration incomplete/manual; removed if rollback restored | Recorded in manifest; next attempt restores or reports manual |
| Pending marker | Before staging | Removed last after successful publication | Kept when rollback cannot restore; removed when legacy restored and no publish | Recorded manifest; next attempt resolves |
| Move/project temporary file | Per cross-device copy / project write (PID in name) | Removed after publish | Removed in catch/finally | Dead-PID stale pattern cleaned on next migration; live-owner temps preserved |
| Markdown mutation lock | `withMarkdownMutationLock` per scope attempt | Released by Effect scope | Released by Effect scope | Released by Effect scope |
| Clock timers (`Effect.sleep`/deadline) | Scoped Effect timeout | Interrupted/completed | Scoped | Scoped with fiber interruption |

Every finalizer/timeout is bounded: lease release is synchronous; rollback/restoration cleanup uses the 2000 ms Clock-checked budget; markdown lock wait is the existing 5000 ms deadline; retries are capped at one (2 attempts) or one lock wait.

## Performance guardrails

- Startup/no-legacy path: no new file reads or lease DB when legacy root is absent; file-only roots skip lease DB; recovery/artifact cleanup runs only with a pending marker or recorded manifest.
- Success paths: sync performs exactly one attempt per scope, one lock per file, no sleeps; project merge unchanged reads/writes plus one temp file + rename only when writing; same-filesystem move remains `rename`.
- Failure paths are bounded: max 2 sync attempts, max 5 s migration lock wait, lock busy not retried inline, cleanup budget 2000 ms.
- No added top-level imports beyond existing `effect/*` subpaths; no `effect/Schema`, barrel imports or new dependencies. Loading through Pi's jiti loader must stay within +15% median of the base commit on the same machine.
- `PI_TIMING` disabled never measures (no clock read per `lifecycle-timing.ts`).

## Risks and trade-offs

- Manifest format is an internal file format change: readers must tolerate old plain markers and a partially written marker (atomic write + fallback manual recovery). Never delete files not proven owned by identity.
- Identity checks rely on `dev`/`ino` on POSIX and Windows Node stats; filesystems that synthesize unstable inodes may classify a destination as unowned (manual recovery, safe direction).
- Two-attempt sync retry can double work for deterministic read errors, but leaves normal success untouched and is bounded; lock contention is excluded from inline retry.
- Adding Effect imports to the migration module may affect cold-start cost slightly; subpath imports and loader benchmark gate it.
- Existing tests use injected `moveFile`/`publishDatabaseFile`/`retireDatabaseFile` hooks and stay unchanged; new isolated regression test files use additive seams (`copyFile`, `renameFile`, `linkFile`, `restoreDatabaseFile`, clock seams).

## Migration/rollout

Ship as an internal reliability change with no user data rewrite or schema bump. On first start after upgrade, the new code handles both new markers and any old marker left by a previous interrupted migration. Reverting the code leaves existing files, markers and legacy backups readable by the previous version's conservative logic.
