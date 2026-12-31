## ADDED Requirements

### Requirement: Skill write temporary-file cleanup
The extension SHALL write each skill file, migration sentinel, and scope-move copy through a temporary file in the destination directory and SHALL remove that temporary file if the write or final rename fails, leaving any existing destination content unchanged.

#### Scenario: Failed skill write leaves no temporary file
- **WHEN** a skill write fails after creating its temporary file, such as when the destination cannot be replaced
- **THEN** the temporary file is removed and the previous destination content remains unchanged

### Requirement: Serialized skill mutations
The extension SHALL serialize concurrent mutations of the same skill across sessions so that completed changes are not silently lost, concurrent deletes remove the skill once, and concurrent creates of the same slug yield one skill and one duplicate conflict. A mutation unable to acquire the lock within the wait budget SHALL fail with a retryable error and leave the skill unchanged.

#### Scenario: Concurrent section patches are all kept
- **WHEN** multiple patches to different sections of the same skill run concurrently
- **THEN** every section is present afterwards and the version increments once per patch

#### Scenario: Concurrent description and body updates are both kept
- **WHEN** a description-only update and a body-only update to the same skill run concurrently
- **THEN** the final skill has both the new description and the new body

#### Scenario: Concurrent deletes remove the skill once
- **WHEN** two deletes of the same skill run concurrently
- **THEN** one reports success, the other reports not found, and the skill file and empty slug directory are gone

#### Scenario: Concurrent creates produce one skill
- **WHEN** two creates for the same slug run concurrently
- **THEN** one reports success, the other reports a duplicate conflict, and one complete skill file exists

### Requirement: Skill mutation lock scope and storage
The extension SHALL acquire skill mutation locks only after project trust and skill visibility checks allow the operation, SHALL keep lock database files outside managed skill roots and outside a repository even when a custom memory directory points into it, and SHALL release each lock when its mutation succeeds or fails.

#### Scenario: Repository skill mutations leave no lock files in the worktree
- **WHEN** a trusted repository skill is created and patched
- **THEN** no lock database or lock directory is created under the repository worktree or its skills root

#### Scenario: Untrusted repository mutations refuse before locking
- **WHEN** a repository skill is hidden by the project trust gate and a patch, update, delete, or move is requested
- **THEN** the trust refusal is returned, no lock is acquired, and no lock file is created in the worktree

#### Scenario: Custom memory directory keeps lock files outside the repository
- **WHEN** the configured global memory directory and project skills write root both lie inside a repository and skills are created, patched, and moved there
- **THEN** the operations succeed and no lock database or lock directory is created anywhere in the repository

### Requirement: Trust recheck after lock acquisition
The extension SHALL re-check project trust after acquiring a mutation lock and before reading or writing a project skill, and SHALL refuse with the trust error when trust was revoked while the operation waited.

#### Scenario: Revoked trust during create wait refuses the create
- **WHEN** a project skill create waits for its lock and the project becomes untrusted before the lock is acquired
- **THEN** the create fails with the project trust error and no project skill directory is written

#### Scenario: Revoked trust during existing-skill writes refuses the write
- **WHEN** a patch, update, delete, or move of a project skill waits for its lock and the project becomes untrusted before the lock is acquired
- **THEN** each operation fails with the project trust error and the skill file remains unchanged

### Requirement: Move locks both endpoints
The extension SHALL lock both the canonical source and destination skill paths for a scope move, pin the active project identity and destination root for the operation, acquire each unique lock once in deterministic order, and re-check destination conflicts after acquiring them. A context switch or failed lock acquisition SHALL release locks already held and leave source and destination unchanged.

#### Scenario: Concurrent move and create have one winner
- **WHEN** a global skill is moved to the active project while a project skill with the same slug is created concurrently
- **THEN** exactly one succeeds, the other reports a conflict, and the remaining skill files match the winner with no overwritten destination

#### Scenario: Opposite moves do not deadlock
- **WHEN** global and project skills share a slug and are moved to each other's scopes concurrently
- **THEN** both finish without waiting for the lock timeout, both report a scope conflict, and both skill files remain unchanged

#### Scenario: Failed destination lock releases the source lock
- **WHEN** acquiring the destination lock fails during a move after the first lock was acquired
- **THEN** the move reports failure, source and destination remain unchanged, and a retry succeeds without waiting on a leaked lock

#### Scenario: Project switch during move wait refuses the move
- **WHEN** a move waits for its locks and the active project changes from one project root to another before the lock is acquired
- **THEN** the move reports that the active project changed and no skill file is written to either project root

### Requirement: Flat migration source and destination locking
The extension SHALL acquire locks for both a flat Markdown skill source and its destination skill path before re-reading the source, and SHALL write the destination from that locked re-read so a concurrent patch is preserved.

#### Scenario: Concurrent patch during flat migration is preserved
- **WHEN** a flat Markdown skill is patched while its migration waits for the destination lock
- **THEN** migration rereads the updated source under the source and destination locks, writes the patched content to the destination, and removes the flat source

### Requirement: Serialized legacy skill migration
The extension SHALL serialize legacy skill migration across sessions so each legacy file is migrated at most once per destination, SHALL normalize flat Markdown files before consulting the sentinel, and SHALL write the sentinel only after the legacy phase finishes without new warnings or thrown failures.

#### Scenario: Concurrent migration runs migrate once
- **WHEN** two sessions run legacy skill migration at the same time against the same legacy file
- **THEN** the legacy skill is migrated once in total, both runs report no warnings, and the sentinel exists

#### Scenario: Thrown migration failure retries without a sentinel
- **WHEN** a migration run throws before scanning legacy files, such as when the legacy skills path is not a directory
- **THEN** the run returns a warning, writes no sentinel, and a later run with readable legacy files migrates them and writes the sentinel

#### Scenario: Retry skips already migrated legacy files
- **WHEN** a legacy file was migrated during a run that produced a warning and migration runs again
- **THEN** the existing migrated file is unchanged, the run reports it as skipped, and no duplicate skill is created

#### Scenario: Flat migration warnings do not suppress the sentinel
- **WHEN** flat Markdown normalization records a warning while the legacy directory migrates cleanly
- **THEN** the legacy skill is migrated, the sentinel is written, and a later run still retries the flat normalization

### Requirement: Migration fast path avoids lock overhead
The extension SHALL skip acquiring the migration lock when the sentinel exists and no flat Markdown files remain, and SHALL write the sentinel without acquiring a lock when no legacy source exists.

#### Scenario: Steady state skips the migration lock
- **WHEN** the sentinel exists and no flat Markdown files remain under the global skills root
- **THEN** migration returns no work and acquires no lock

#### Scenario: Empty install records the sentinel without a lock
- **WHEN** the sentinel is missing and neither flat Markdown files nor the legacy skills directory exist
- **THEN** migration writes the sentinel atomically and acquires no lock

### Requirement: Skill lifecycle timing contains no content
When lifecycle timing is enabled, the extension SHALL emit a skill migration timing line containing only a static label and duration, and never skill names, paths, descriptions, or bodies.

#### Scenario: Migration timing omits skill content
- **WHEN** lifecycle timing is enabled and legacy skills migrate
- **THEN** one timing line names the skill migration label and duration and contains no legacy skill name, description, or body text

### Requirement: Contended acquisition across session teardown
The extension SHALL track a contended mutation lock acquisition in its shared coordinator until the acquisition settles, so last-session teardown cannot evict the coordinator and a retry cannot reopen a leaked idle handle; once the acquisition or operation settles, teardown SHALL close the coordinator.

#### Scenario: Last-session teardown during a contended mutation closes the coordinator
- **WHEN** the last session closes while a mutation waits on a held skill mutation lock and the holder then releases it
- **THEN** the waiting mutation completes, and the coordinator closes its cached handle without reopening a leaked coordinator
