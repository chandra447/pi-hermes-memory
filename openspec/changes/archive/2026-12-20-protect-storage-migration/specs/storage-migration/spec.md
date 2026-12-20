## ADDED Requirements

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
