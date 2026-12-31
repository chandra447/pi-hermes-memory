# storage-migration Specification

## Purpose
Migrates legacy extension storage roots, SQLite session databases, and legacy project-memory directories into the current layout without losing existing data or overwriting newer destination content.

## Requirements

### Requirement: Extension root migration trigger and no-op boundaries
The extension SHALL migrate the legacy extension storage root `<agentRoot>/memory` into `<agentRoot>/pi-hermes-memory` at startup (or at first memory initialization when lazy initialization is active) whenever `memoryDir` is unset or points to the legacy root. A custom `memoryDir` other than the legacy root SHALL disable legacy-root migration. Migration SHALL be a no-op returning zero counts when the legacy and target roots resolve to the same directory or the legacy root does not exist.

#### Scenario: Legacy root migrates to default root
- **WHEN** `<agentRoot>/memory` exists and no custom `memoryDir` is configured
- **THEN** its contents are migrated into `<agentRoot>/pi-hermes-memory`

#### Scenario: Custom memory directory disables migration
- **WHEN** `memoryDir` is configured to a directory other than `<agentRoot>/memory`
- **THEN** legacy-root migration does not run

#### Scenario: Missing legacy root is a no-op
- **WHEN** the legacy root does not exist
- **THEN** migration returns zero moved, merged, and skipped counts with no errors

### Requirement: Ordinary file and directory migration
Migration SHALL move files and nested directories from the legacy root to the target root while never overwriting a file that already exists at the target. Files newly placed in the target SHALL increment `moved`; recursive directory merges SHALL increment `merged`; files skipped because a target entry already exists SHALL increment `skipped`. Emptied legacy subdirectories and an emptied legacy root SHALL be removed best-effort, and per-entry move failures SHALL be recorded as warnings.

#### Scenario: Files and nested directories move
- **WHEN** the legacy root contains `MEMORY.md` and `skills/abc/SKILL.md` and the target is empty
- **THEN** both files exist at the target, `moved` is at least one, and there are no warnings

#### Scenario: Existing destination files win
- **WHEN** both legacy and target contain `MEMORY.md`
- **THEN** the target file keeps its existing content and `skipped` is at least one

### Requirement: SQLite session database generation migration
When the legacy root contains `sessions.db` (with optional `sessions.db-wal` and `sessions.db-shm` sidecars), migration SHALL publish one consistent destination `sessions.db` without WAL or SHM sidecars, preserving committed WAL-only transactions and passing SQLite integrity checks, and SHALL remove the legacy database generation. A valid database SHALL be staged from a read-only backup snapshot; a corrupt legacy database SHALL be preserved by moving and publishing the raw generation files.

#### Scenario: WAL contents survive migration
- **WHEN** the legacy database has committed rows present only in `sessions.db-wal`
- **THEN** the destination `sessions.db` contains those rows, no destination WAL/SHM files exist, and all legacy database files are gone

#### Scenario: Corrupt raw generation is still migrated
- **WHEN** legacy `sessions.db` is not a valid SQLite database
- **THEN** the raw database files are published at the target and the migration reports no critical failure

#### Scenario: Symlinked database is preserved as a symlink
- **WHEN** legacy `sessions.db` is a symlink without sidecars
- **THEN** the destination `sessions.db` is a symlink preserving the target relationship

#### Scenario: Symlink combined with sidecars is rejected
- **WHEN** legacy `sessions.db` is a symlink and legacy SQLite sidecars exist
- **THEN** the migration records a critical `sessions.db` failure and leaves the legacy generation intact

### Requirement: Critical database failure stops ordinary migration
A failure migrating `sessions.db` SHALL be reported in `criticalFailures` with the database name and source/target paths, and the migration SHALL return without moving the remaining legacy files. On a successful database migration, legacy database leaf files SHALL not be moved again by the ordinary file pass.

#### Scenario: Failed database publish leaves legacy files in place
- **WHEN** publishing `sessions.db` throws
- **THEN** `criticalFailures` contains an entry named `sessions.db`, the destination has no `sessions.db`, and the legacy `sessions.db` remains

#### Scenario: Non-database files wait behind a database failure
- **WHEN** `sessions.db` migration reports a critical failure
- **THEN** ordinary legacy files are not moved to the target during that run

### Requirement: Database migration pending boundary
The extension SHALL consider a database migration pending whenever the destination contains the `.sessions-db-migration-pending` marker or the legacy `sessions.db` exists while the destination `sessions.db` does not. While the marker exists during publication, SQLite database opening SHALL be blocked; the marker SHALL be removed after a successful migration.

#### Scenario: Pending before destination publication
- **WHEN** migration is publishing a legacy database generation
- **THEN** the pending check reports true until the destination generation is complete, and false after migration succeeds

#### Scenario: Pending state blocks database opening
- **WHEN** startup detects that database migration is pending
- **THEN** opening the session database is refused until migration completes

### Requirement: Existing destination database handling
When the destination already has `sessions.db` and no pending marker exists, migration SHALL skip the legacy database untouched and continue with ordinary files. With a pending marker and both generations present, it SHALL report a critical `sessions.db` failure requiring manual recovery. A pending marker with legacy gone and a complete destination SHALL be cleared. Partial generations SHALL be critical and retryable.

#### Scenario: Existing destination database is not overwritten
- **WHEN** legacy has `sessions.db` and `sessions.db-wal` while the destination already has `sessions.db` and no pending marker
- **THEN** the destination database is unchanged, no destination sidecars are created, legacy sidecars remain, and there is no critical failure

#### Scenario: Both generations with pending marker require manual recovery
- **WHEN** the pending marker exists and both legacy and destination `sessions.db` exist
- **THEN** a critical `sessions.db` failure reports that manual recovery is required

#### Scenario: Interrupted publication with complete destination is finalized
- **WHEN** the pending marker exists, legacy `sessions.db` is absent, and destination `sessions.db` exists
- **THEN** the marker is removed and no critical failure is reported

#### Scenario: Destination partial sidecars are critical
- **WHEN** the destination has SQLite sidecars without a `sessions.db` file
- **THEN** a critical `sessions.db` failure reports the partial destination generation

#### Scenario: Legacy sidecars without database are critical
- **WHEN** legacy has `sessions.db-wal` or `sessions.db-shm` without `sessions.db`
- **THEN** a critical `sessions.db` failure reports that legacy sidecars exist without `sessions.db`

### Requirement: Database migration lease
Migration SHALL take a lease for the legacy `sessions.db` to `sessions.db` generation pair and wait up to 5 seconds for a concurrent migration attempt before reporting a critical failure; a lease held for at least 300000 ms is reclaimable as stale.

#### Scenario: Migration lease timeout
- **WHEN** another migration holds the lease for more than 5 seconds
- **THEN** the migration reports a critical `sessions.db` failure about a migration already in progress

#### Scenario: Stale migration lease can be reclaimed
- **WHEN** a migration lease has been held for at least 300000 ms without being released
- **THEN** a new migration attempt can acquire the lease and proceed

### Requirement: Concurrent writer protection during database migration
On POSIX, migration SHALL hold a SQLite write exclusion for the legacy generation through snapshot publication and source retirement and move the generation while it remains held. On Windows, where the exclusion must be closed before moving, migration SHALL revalidate the retired generation before publication: it SHALL refuse to publish when a concurrent write changed the generation and refuse to migrate when another process still has the legacy generation open, leaving it intact for retry.

#### Scenario: Concurrent writer is blocked during migration
- **WHEN** another connection tries to write to the legacy database while migration holds its write lock
- **THEN** the write is rejected as busy while the snapshot is published

#### Scenario: Windows live holder defers migration
- **WHEN** on Windows another process keeps the legacy WAL database open and the generation cannot be moved past the holder
- **THEN** migration reports a critical `sessions.db` failure, publishes nothing, and a retry after the holder exits succeeds

#### Scenario: Windows overtaking write prevents publication
- **WHEN** on Windows a concurrent write reaches the legacy generation while it is being retired
- **THEN** migration reports a critical failure, does not publish the older snapshot, and restores the newer legacy generation

### Requirement: Rollback and recovery artifact preservation
On any database migration failure, the extension SHALL remove only destination files it published, restore the moved legacy generation to the legacy root when possible, and preserve the retirement directory plus the pending marker when restoration is incomplete. It SHALL never delete a destination generation that appeared concurrently and was not published by this migration. Temporary staging and retirement directories SHALL be removed after a successful migration.

#### Scenario: Failed retirement rolls back for retry
- **WHEN** moving the legacy database generation into retirement throws after moving one file
- **THEN** the legacy database is restored, the destination has no database, and retrying migration succeeds

#### Scenario: Concurrent destination is preserved on failure
- **WHEN** another process creates the destination database while source retirement fails
- **THEN** the concurrent destination database is preserved, the legacy database remains at its source, and the migration remains pending

#### Scenario: Incomplete rollback preserves recovery artifacts
- **WHEN** retirement failure leaves a concurrent successor at the legacy path so restoration cannot complete
- **THEN** the retirement directory is preserved and the critical failure message names the preserved recovery artifacts

### Requirement: Legacy project memory migration timing
The extension SHALL run legacy project memory migration at extension startup when lazy initialization is inactive, and at the first memory initialization when lazy initialization is active. Migration SHALL be non-destructive: legacy project directories remain in place as a backup after copying or merging.

#### Scenario: Non-lazy startup migrates project memories
- **WHEN** the extension starts without lazy initialization and legacy project folders exist
- **THEN** their memory entries are copied or merged into the configured projects directory during startup

#### Scenario: Lazy startup migrates on first use
- **WHEN** lazy initialization is active and the extension starts
- **THEN** legacy project memory migration is deferred until the first memory initialization

### Requirement: Legacy project memory directory migration
The extension SHALL scan top-level directories under the agent root for legacy project memory folders and copy or merge each into `<agentRoot>/<projectsMemoryDir>/<name>/MEMORY.md` without modifying legacy files. Destination files SHALL contain trimmed, non-empty entries joined by the `\n§\n` delimiter. It SHALL skip directories named `memory`, `pi-hermes-memory`, `skills`, or the configured projects directory, dot-prefixed names, and directories without `MEMORY.md`.

#### Scenario: Legacy project memory is copied
- **WHEN** `<agentRoot>/project-a/MEMORY.md` exists and the new project file does not
- **THEN** its trimmed entries are written to `<agentRoot>/projects-memory/project-a/MEMORY.md` joined by the delimiter, the legacy file is unchanged, and counters report one scanned and one copied

#### Scenario: Empty legacy project memory is scanned and skipped
- **WHEN** `<agentRoot>/project-a/MEMORY.md` exists but contains no non-empty entries
- **THEN** the project counts as scanned and skipped and no destination file is created

#### Scenario: Global and destination directories are skipped
- **WHEN** only `<agentRoot>/memory/MEMORY.md` and files under the projects directory exist
- **THEN** migration scans zero legacy projects and changes nothing

#### Scenario: Per-directory error is reported as a warning
- **WHEN** reading or writing one legacy project directory fails
- **THEN** the result records a warning prefixed with that directory name and continues with other directories

### Requirement: Legacy project memory merge semantics
When the destination project memory file already exists, migration SHALL split both files on the `\n§\n` delimiter, trim and drop empty entries, keep all destination entries in order, and append only legacy entries not exactly present in the destination. An empty legacy file or a merge that adds nothing SHALL leave the destination untouched and count the project as skipped. Per-directory errors SHALL be recorded as warnings naming the directory.

#### Scenario: Only new legacy entries are appended
- **WHEN** the legacy file has entries `shared` and `legacy only` while the destination has `shared` and `new only`
- **THEN** the destination becomes `shared`, `new only`, `legacy only` in order and counters report one merged

#### Scenario: Already-present entries are skipped
- **WHEN** every non-empty legacy entry already exists in the destination
- **THEN** the destination is unchanged and the project is counted as skipped

### Requirement: Scoped migration lease and interruption cleanup
Database migration SHALL acquire its cross-process lease only when a database generation or pending recovery needs it and SHALL release it on success, failure, abort, and shutdown. Lease waiting SHALL observe one 5000 ms deadline without blocking shutdown; an aborted attempt SHALL leave retryable recovery state and SHALL NOT hold the lease for the next attempt.

#### Scenario: Database migration lease is scoped and released on abort
- **WHEN** a database migration is aborted while holding its lease during backup or retirement
- **THEN** the call rejects with the abort reason, the lease is released before it settles, and a following migration acquires the lease without waiting for the stale timeout and completes from retryable recovery state

#### Scenario: File-only migration skips the database lease
- **WHEN** the legacy root has ordinary files but no SQLite generation and no pending migration marker exists
- **THEN** ordinary files migrate and no lock database is created or opened

#### Scenario: Lease wait timeout is a retryable failure
- **WHEN** another migration holds the lease beyond 5000 ms under an injected clock
- **THEN** the migration reports a `sessions.db` failure with `retryable: true`, the existing already-in-progress message, and no database published

### Requirement: Typed database migration failure outcomes
Each critical `sessions.db` failure SHALL include `code`, `retryable`, `name`, `source`, `target` and `message`. Lock contention, active writers, concurrent writes, I/O failures, partial generations and retryable rollback failures SHALL set `retryable: true`; conflicting recovered generations SHALL use `code: "manual-recovery"` with `retryable: false`. A startup failure SHALL reject with the `sessions.db migration failed: ` prefix, skip synchronization and the success callback.

#### Scenario: Retryable database failures carry typed codes
- **WHEN** migration fails because of a lease timeout, an active legacy writer, an injected retirement or publication I/O error, or a retryable rollback failure
- **THEN** the critical failure has `retryable: true`, a non-empty `code` distinct for each cause, and keeps the existing `name`, `source`, `target` and `message` fields

#### Scenario: Completed publication survives a recreated legacy database
- **WHEN** a completed owned destination remains behind a pending marker and a legacy database is recreated before the next attempt
- **THEN** the destination bytes remain unchanged, a retryable-false `manual-recovery` failure is reported, and both generations plus the marker are preserved

#### Scenario: Conflicting recovered generations require manual recovery
- **WHEN** rollback is blocked by a concurrent legacy successor or a concurrent destination generation remains alongside the legacy generation
- **THEN** the critical failure has `code: "manual-recovery"`, `retryable: false`, names the preserved recovery artifacts, and a retry preserves both generations without deleting either

#### Scenario: Startup migration failure preserves the typed outcome
- **WHEN** startup migration reports a critical `sessions.db` failure
- **THEN** the startup call rejects with `sessions.db migration failed: ` plus the failure message and the typed failure, does not run synchronization or the success callback, and leaves the migration retryable or manual per its `retryable` flag

### Requirement: Atomic resumable legacy file moves
Cross-filesystem legacy file moves SHALL copy into a temporary entry beside the destination and publish the destination without overwriting an existing entry; a failed or interrupted copy SHALL leave no partial destination and keep the source. Retrying SHALL finish remaining moves, keep existing destinations, and remove only `.pi-hermes-migration-` temporary entries whose owning process is no longer alive.

#### Scenario: Interrupted cross-filesystem copy leaves the source intact
- **WHEN** a cross-filesystem copy writes part of its temporary entry and then fails
- **THEN** the destination path is absent, the temporary entry is removed, the legacy source remains unchanged, and a warning records the failure

#### Scenario: Retry cleans an abandoned temporary and finishes remaining files
- **WHEN** a move is interrupted after one file and a `.pi-hermes-migration-` temporary entry from a dead process is present in a target directory
- **THEN** the next migration removes the abandoned temporary, moves the remaining files, leaves pre-existing destination files unchanged, and reports no temporary entry

#### Scenario: Active other-session temporary is preserved
- **WHEN** another live process has a `.pi-hermes-migration-` temporary entry in a target directory
- **THEN** migration leaves that temporary untouched and moves only its own entries

#### Scenario: Unsupported hard links preserve the source
- **WHEN** the target filesystem refuses hard-link publication for a temporary entry
- **THEN** migration publishes by same-directory rename only when the destination is absent, and otherwise leaves the source intact, removes only its own temporary, and records a retryable warning

#### Scenario: Directory merge retry keeps existing destination files
- **WHEN** a recursive directory merge fails after moving part of the directory
- **THEN** the next migration moves the remaining entries, removes emptied legacy directories, and keeps the previously moved and pre-existing destination files

### Requirement: Project migration coordinates with active writers
Project migration SHALL hold the destination mutation lock while reading and publishing a merge. If the lock is held, migration SHALL report a retryable failure without changing either file.

#### Scenario: Another session is writing project memory
- **WHEN** migration encounters a locked destination and the writer finishes before the next migration
- **THEN** the next pass keeps the writer's entry and imports the legacy entries once

### Requirement: Interrupted SQLite generation recovery
When a pending marker records an interrupted migration, the next attempt under the lease SHALL preflight legacy conflicts before restoring, restore free legacy paths, delete only owned destination entries, discard stale staging, and retry. It SHALL preserve concurrent or recreated legacy files and completed owned destinations as manual recovery; complete owned publications alone SHALL finalize and clean artifacts. Old markers SHALL keep conservative recovery.

#### Scenario: Legacy conflicts are preflighted before any restore
- **WHEN** an unowned legacy database exists and the retirement copy holds sidecars, including a WAL file
- **THEN** recovery reports `manual-recovery`, restores no retired sidecar next to the unowned legacy file, and preserves the retirement directory

#### Scenario: Interrupted retirement restores and migrates
- **WHEN** an interrupted migration left a pending manifest marker, part or all of the legacy generation in its retirement directory, and no destination generation
- **THEN** the next migration restores all legacy database files, publishes the complete generation with its data intact, and removes the marker, staging and retirement artifacts

#### Scenario: Partial owned publication is replaced from the recovery copy
- **WHEN** an interrupted raw-generation publication left a destination file matching the manifest's recorded identity and the retirement copy still holds the complete generation
- **THEN** the next migration removes only the owned destination file, restores the legacy generation, publishes the complete generation, and removes the artifacts

#### Scenario: Concurrent successor blocks interrupted recovery
- **WHEN** a legacy or destination database path holds a file whose identity does not match the migration manifest
- **THEN** the next migration reports manual recovery, preserves the unowned file and retired generation, and leaves the pending marker in place

#### Scenario: Complete interrupted publication finalizes and removes artifacts
- **WHEN** the destination generation is complete and owned while the pending marker, stale staging and retirement directories remain
- **THEN** the next migration reports no critical failure, leaves the destination unchanged, and removes the marker and owned artifacts

#### Scenario: Legacy marker without a manifest keeps conservative recovery
- **WHEN** the pending marker has no readable manifest
- **THEN** a complete destination with no legacy generation is finalized and any other incomplete or conflicting generation reports manual recovery without deleting unowned files

### Requirement: Retryable rollback restoration
Rollback restoration SHALL use a bounded cleanup budget and SHALL preserve the retirement directory and pending marker when restoration cannot finish. If a legacy path is free, the failure SHALL be retryable and the next attempt SHALL retry restoration from the retained generation before staging; only an unowned file occupying a legacy path SHALL require manual recovery.

#### Scenario: Header read errors are not classified as corruption
- **WHEN** reading the legacy SQLite header fails with an I/O error such as permission denied
- **THEN** migration reports a retryable I/O failure, publishes nothing, and leaves the legacy file in place

#### Scenario: Failed rollback restoration is retried
- **WHEN** an in-run rollback fails to restore a retired legacy file while its legacy path is free
- **THEN** the failure is retryable, the retirement directory and pending marker remain, and the next migration restores the file and completes migration

#### Scenario: Rollback cleanup budget expiry remains retryable
- **WHEN** rollback restoration reaches its bounded cleanup budget between file operations under an injected clock
- **THEN** the migration starts no further restore, returns a retryable `rollback-incomplete` failure, preserves remaining retirement files and the pending marker, and a later attempt completes recovery

### Requirement: Atomic retryable legacy project memory writes
Legacy project memory migration SHALL write destination files through a temporary entry in the target directory and atomic rename, removing temporaries on failure or interruption. A failed project SHALL leave legacy files and destination bytes unchanged, record a typed retryable failure with project name and paths, and succeed on retry without duplicates; merged file mode SHALL be preserved and only `.pi-hermes-migration-` temporaries with a dead owning process SHALL be removed.

#### Scenario: Failed project write preserves the destination and retries
- **WHEN** writing or renaming a merged project memory file fails after the temporary file is created
- **THEN** existing destination bytes and the legacy file are unchanged, the temporary file is removed, the result contains a retryable failure naming the project, and a retry merges the legacy-only entries once

#### Scenario: Abandoned project temporary is removed on retry
- **WHEN** a project directory contains a `.pi-hermes-migration-` temporary owned by a dead process and the destination already holds all legacy entries
- **THEN** migration removes the temporary, counts the project as skipped, and leaves the destination bytes unchanged

#### Scenario: Active project temporary is preserved
- **WHEN** a project directory contains a `.pi-hermes-migration-` temporary owned by a live process
- **THEN** migration leaves that temporary untouched and still writes its destination atomically

#### Scenario: One failed project does not block other projects
- **WHEN** one legacy project directory fails while another is valid
- **THEN** the valid project is copied or merged, the failed project records a warning and typed retryable failure, and a later run retries only the failed project's work

### Requirement: Migration timing diagnostics
When `PI_TIMING` is `1`, database migration, ordinary file migration, legacy project memory migration, and Markdown synchronization SHALL log phase durations through the existing lifecycle timing format with labels `migration.database`, `migration.files`, `project-migration.sweep`, and `sync.markdown`; results and errors SHALL be preserved and disabled timing SHALL stay silent.

#### Scenario: Enabled timing reports migration and sync phases
- **WHEN** `PI_TIMING=1` and each migration or sync phase runs, including a failing phase
- **THEN** each phase logs the lifecycle timing line with its label, and the result or thrown error is unchanged

#### Scenario: Disabled timing adds no migration or sync lines
- **WHEN** `PI_TIMING` is not `1` and migration and sync run
- **THEN** no migration or sync timing line is logged and results are unchanged
