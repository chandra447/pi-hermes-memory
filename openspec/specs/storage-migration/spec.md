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
