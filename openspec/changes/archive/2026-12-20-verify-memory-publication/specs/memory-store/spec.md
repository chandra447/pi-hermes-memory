## ADDED Requirements

### Requirement: Verified publication receipts
A mutation SHALL report success only when a post-publish disk read verifies that every planned entry identity change survived and any unrelated external edits remain present; the receipt's usage, counts, evictions, and the mutation observer SHALL use that same read. A planned change that vanished SHALL NOT be acknowledged, and a verified state over an enforced limit SHALL fail without publishing again.

#### Scenario: Unrelated external edit after publish survives
- **WHEN** an external edit lands after publish and keeps the planned add, replace, or removal
- **THEN** the mutation succeeds with receipt count and usage from the final read, the observer receives those same entries once, and the external edit is retained without another publish

#### Scenario: Vanished planned change is not acknowledged
- **WHEN** an external write overwrites the published add or replacement before verification on every attempt
- **THEN** the result fails with the repeated-change error and never reports success, and entries and observer match final disk

#### Scenario: Verified over-limit state is rejected
- **WHEN** an unrelated external edit pushes the verified file over an enforced limit while the planned change survives
- **THEN** the mutation fails with `Memory is at <current>/<limit> chars after an external change; this update was not acknowledged.` without another publish, and entries and observer match disk

### Requirement: Verified duplicate acknowledgements
A duplicate no-op acknowledgement SHALL verify through the same final disk read used for its observer that the fingerprint used for duplicate planning still matches; if an external write changes the file first, the mutation SHALL retry planning against the new disk state and publish the entry when it is no longer a duplicate.

#### Scenario: Changed file invalidates duplicate acknowledgement
- **WHEN** a duplicate add plans against a file that changes before the final read
- **THEN** the mutation retries, publishes the entry against the new disk state, reports `Entry added.`, and the observer matches the final entries

### Requirement: Attempt-isolated bounded conflict retries
Each mutation attempt SHALL derive its plan from one disk snapshot and publish against that snapshot's fingerprint, isolated from reloads. After a conflict the store SHALL re-read disk and re-derive the operation, retrying at most twice and stopping on cancellation or a plan that no longer applies; exhaustion SHALL keep the existing repeated-change error and reconcile final entries. Cancellation after a conflict SHALL reconcile entries and observer from final disk state.

#### Scenario: In-flight plan is isolated from reload
- **WHEN** the store reloads from disk after an add plan is built but before publish
- **THEN** the planned add still publishes, the receipt reflects verified disk, and `entry_count` includes both entries

#### Scenario: Retry replans from current disk truth
- **WHEN** an external editor adds or removes entries before a conflict retry
- **THEN** the retry plans against the new disk state, preserves the external edit alongside the mutation, and performs at most three publish attempts

#### Scenario: Exhausted conflict attempts are bounded
- **WHEN** every verification read mismatches as the same external edit recurs
- **THEN** exactly three attempts run, the result fails with `Memory file changed repeatedly during this update. No external changes were overwritten. If you edited the file manually, re-run the memory tool or /memory-sync-markdown after the file is stable.`, and entries and observer match final disk

#### Scenario: Cancellation stops retry and reconciles
- **WHEN** the caller aborts after a conflict
- **THEN** the result fails with `Memory mutation cancelled.`, no further publish occurs, and entries and observer reconcile to final disk entries with no optimistic residue

#### Scenario: Retry plan invalidated by external edit fails
- **WHEN** an external edit removes the target or fills the limit before a retry
- **THEN** the retry returns that plan's existing no-match, duplicate, or capacity error and does not publish stale entries

### Requirement: Entry identity from decoded text and scope metadata
Entry identity SHALL be decoded text plus optional `project64` scope, ignoring `created` and `last` values and metadata-comment spacing; legacy entries without metadata SHALL use trimmed text with no scope. Receipt verification and artifact comparison SHALL use this identity only, never raw bytes or artifact filename timestamps.

#### Scenario: Metadata-only external rewrite keeps identity
- **WHEN** an external editor changes only `created` or `last` metadata of an entry after publish
- **THEN** the mutation succeeds without another publish, its entry identity is unchanged, and no missing entry is reported

#### Scenario: Text or scope change is a different identity
- **WHEN** an external editor changes an entry's text or `project64` scope after acknowledgement
- **THEN** the old identity is treated as absent from the live entries and the new identity is not treated as acknowledged until a later successful write

#### Scenario: Legacy entries use trimmed text and no scope
- **WHEN** an artifact and the live file contain the same metadata-free entry with surrounding whitespace
- **THEN** both have the same identity and the artifact is not treated as absent-bearing for that entry

#### Scenario: Artifact filename timestamps are not identity
- **WHEN** two artifacts have identical content but filename timestamps skewed ahead or behind their mtimes
- **THEN** comparison uses entry identity and retention uses mtime only for ordering, not identity

### Requirement: Conservative absent-entry artifact retention
Before retention unlinks a retired or conflict artifact, the store SHALL compare its entries by identity with live target entries. Within existing age, count, and byte limits, artifacts containing absent entries SHALL be preferred over present-only artifacts of the same category; hard age limits SHALL still apply, entries SHALL never be restored to the live file, and retention SHALL report retained and dropped absent-entry artifact counts.

#### Scenario: Absent-entry artifact preferred over present-only artifact
- **WHEN** 32 present-only retired artifacts fill the count budget and an older retired artifact contains an entry absent from the live file
- **THEN** retention keeps the absent-entry artifact, unlinks one present-only artifact, keeps the count and byte caps, and reports one retained and zero dropped absent-entry artifacts

#### Scenario: Hard age limit still removes absent-entry artifact
- **WHEN** a retired or conflict artifact older than 30 days contains an entry absent from the live file
- **THEN** retention unlinks it, reports it as dropped, and keeps the existing age guarantee

#### Scenario: Byte budget preference keeps caps
- **WHEN** large retired artifacts exceed 64 MiB and an older absent-entry artifact fits only by replacing one present-only artifact
- **THEN** retained bytes stay at or below 64 MiB, the absent-entry artifact remains, and counts report the preference

#### Scenario: Live file is never resurrected or rewritten
- **WHEN** an absent-entry artifact is retained by write-time pruning or maintenance sweep
- **THEN** live target bytes are unchanged, no entry is added, and no new sidecar or journal file is created

#### Scenario: Deliberate removals cannot be distinguished (known limitation)
- **WHEN** `memory_remove` or eviction removes an entry and an older artifact still contains it
- **THEN** retention treats that entry as absent and may favor the artifact, and reported counts include deliberate removals without identifying them

#### Scenario: No live file keeps existing pruning
- **WHEN** a dormant store has no live target file and excess artifacts
- **THEN** existing count, byte, and age retention applies, no memory file is created, and no journal is created

### Requirement: Typed failure outcomes
Expected mutation failures SHALL remain `success: false` values with existing error text plus an additive `error_code` of `write_conflict`, `cap_exceeded`, or `cancelled`; internal conflict control flow SHALL be distinguishable without message matching. Recovery maintenance SHALL keep `failedStores` and add typed failure records containing a path and an error code (lock, read, prune, or maintenance failures) and additive absent-entry counts without entry content.

#### Scenario: Conflict, capacity, and cancellation carry codes
- **WHEN** retries exhaust, an enforced cap rejects a plan or verified state, or a mutation is cancelled
- **THEN** results carry `write_conflict`, `cap_exceeded`, or `cancelled` respectively with `success: false` and existing error text

#### Scenario: Maintenance failures are typed and isolated
- **WHEN** a store sweep fails on lock, read, or prune work
- **THEN** `failedStores` contains that directory, `failures` contains `{path, code}` for it, `storesMaintained` excludes it, and other stores still succeed

#### Scenario: Maintenance pruning failures propagate
- **WHEN** directory enumeration, artifact inspection, retirement, or removal fails during a sweep
- **THEN** the store is reported in `failedStores` with code `prune_failed`, `storesMaintained` excludes it, and the failure is not swallowed

#### Scenario: Maintenance counts omit entry content
- **WHEN** retention retains or drops absent-entry artifacts during a sweep
- **THEN** the result reports retained and dropped counts and typed failures only, with no entry text

### Requirement: Performance, lazy startup, and content-safe timing
Publication and maintenance SHALL add no runtime dependency, no journal, and no I/O at module import, store construction, lazy startup, or prompt rendering. Artifact contents SHALL be read only when retention would unlink or swap a candidate, bounded by existing retention byte limits, with no extra write on successful mutations. Timing output SHALL use existing `PI_TIMING` lifecycle timing with labels, counts, and durations only—never entry text.

#### Scenario: Lazy startup and successful mutation add no sidecar
- **WHEN** lazy startup and a successful mutation run
- **THEN** no memory file, database, journal, or new sidecar is read or written on startup, and a successful mutation creates no extra file beyond existing recovery artifacts

#### Scenario: Artifact bytes are read only for retention decisions
- **WHEN** artifacts are within age, count, and byte limits and a mutation succeeds
- **THEN** retention does not read artifact contents, and content reads occur only for candidates being unlinked or swapped, skipping entries above the existing 64 MiB cap

#### Scenario: Timing output carries no content
- **WHEN** `PI_TIMING=1` runs a conflict and an absent-entry retention sweep with a unique entry marker
- **THEN** any timing lines match `[pi-hermes-memory timing] <label>: <ms>ms`, and logs, results, and failure records contain no marker text

## MODIFIED Requirements

### Requirement: Entry serialization and metadata
Entries SHALL be stored in file order joined by `\n§\n`, trimmed, blank entries ignored, identical raw entries deduplicated preserving first occurrence, and written with an HTML metadata comment carrying `created`, `last`, and optional `project64`; legacy entries without metadata SHALL default dates to today, and content containing `\n§\n` SHALL be rejected before publishing.

#### Scenario: Reading deduplicates identical raw entries
- **WHEN** a file contains duplicate raw `\n§\n`-separated entries among distinct entries
- **THEN** loading returns unique raw entries in first-occurrence order and strips metadata from read APIs
- **AND** the same visible text with different metadata comments is not deduplicated on load because only adding compares decoded text

#### Scenario: New entries carry created and last dates
- **WHEN** an entry is added to any target
- **THEN** the file contains the trimmed entry followed by ` <!-- created=YYYY-MM-DD, last=YYYY-MM-DD -->` using today's UTC date for both fields

#### Scenario: Legacy entries without metadata default to today
- **WHEN** a file contains plain entry text with no metadata comment
- **THEN** it decodes with today's UTC date for `created` and `last` and no project scope

#### Scenario: Embedded delimiter splits content (known limitation)
- **WHEN** a legacy file already contains two fragments separated by `\n§\n`
- **THEN** the reader continues to load both fragments as separate entries in file order

#### Scenario: Delimiter-containing content is rejected
- **WHEN** content containing `\n§\n` is added, replaced, planned, or included in a failure write
- **THEN** the mutation fails before publishing with a delimiter error, disk bytes and entries are unchanged, and one logical entry never persists as two

#### Scenario: Project metadata and Unicode round-trip
- **WHEN** an entry is written with a project scope or with CJK text and emoji
- **THEN** the project scope round-trips through the base64url `project64` metadata field and the text is preserved
