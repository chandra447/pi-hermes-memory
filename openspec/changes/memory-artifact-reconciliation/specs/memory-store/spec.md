## ADDED Requirements

### Requirement: Durable entry ledger
A successful mutation SHALL append one line per entry identity it added or removed to `<memoryDir>/.memory-ledger.jsonl`. Each line SHALL carry `v`, `at`, `op` (`ack`, `remove`, or `evict`), `target`, and an HMAC-SHA-256 of the identity under a random 32-byte key in `<memoryDir>/.memory-ledger.key`, and SHALL carry no entry text. The ledger SHALL rotate to `.memory-ledger.1.jsonl` at 2 MiB keeping one generation.

#### Scenario: Acknowledged add and deliberate removal are recorded
- **WHEN** an add and then a removal succeed for a memory entry
- **THEN** the ledger has an `ack` line and a `remove` line for that entry's identity hash
- **AND** the file contains no entry text

#### Scenario: Failed or no-op mutation records nothing
- **WHEN** a replacement matches no entry, a delete fails, or a plan carries no operations
- **THEN** no ledger line is appended

#### Scenario: Latest record time decides an identity
- **WHEN** an identity was removed and later added again, in any append order
- **THEN** the record with the later `at` decides, file order only breaks a tie, and the ledger reports the identity as acknowledged

#### Scenario: Rotation bounds the file
- **WHEN** appending would exceed 2 MiB
- **THEN** the current generation becomes `.memory-ledger.1.jsonl`, the new line lands in a fresh file, and older history is dropped

#### Scenario: Identity hash resists a word list
- **WHEN** a short entry is recorded
- **THEN** the line holds an HMAC under the directory's key, so the text cannot be recovered by hashing candidates
- **AND** the key file is created with owner-only permissions and never contains entry text

#### Scenario: Failed rotation skips the append
- **WHEN** the rotation rename fails twice, for example because a held-open handle blocks it
- **THEN** the record is not appended, the ledger does not grow past its bound, and the identities that record named are marked stale in `<memoryDir>/.memory-ledger.stale`
- **AND** a removal already on disk for a stale identity stops counting until a later append for that identity lands

#### Scenario: A tool-initiated drop is recorded as evict
- **WHEN** a capacity eviction or a consolidation rewrite drops an entry without a per-entry instruction
- **THEN** the ledger records `op: evict` for that identity, a consolidation's replacement text also records `ack`, and an evicted identity keeps the absent-entry preference
- **AND** the record keeps `v: 1`, because a reader that predates `evict` skips one line instead of skipping every line

#### Scenario: A record time never goes backwards
- **WHEN** the wall clock steps backwards between two records for one identity, or they share a millisecond
- **THEN** the later append still carries the higher `at`, stamped as the maximum of the ledger's own highest `at` and the clock

#### Scenario: An unusable key is reported, not replaced
- **WHEN** `.memory-ledger.key` exists but is not 64 hex characters or cannot be read
- **THEN** the mutation still succeeds and carries a warning naming the key, the key is left untouched, and `/memory-reconcile` reports that the ledger is disabled for that store

## MODIFIED Requirements

### Requirement: Conservative absent-entry artifact retention
Before retention unlinks a retired or conflict artifact, the store SHALL compare its entries by identity with live entries and with identities the entry ledger recorded as removed. Within existing age, count, and byte limits, artifacts holding unknown or acknowledged-but-unremoved entries SHALL be preferred over present-only artifacts; hard age limits still apply, entries SHALL never be restored, and retained and dropped counts SHALL be reported.

#### Scenario: Absent-entry artifact preferred over present-only artifact
- **WHEN** 32 present-only retired artifacts fill the count budget and an older retired artifact contains an entry absent from the live file
- **THEN** retention keeps the absent-entry artifact, unlinks one present-only artifact, keeps the count and byte caps, and reports one retained and zero dropped absent-entry artifacts

#### Scenario: Recorded removal is reconciled history
- **WHEN** 32 present-only retired artifacts fill the count budget and an older artifact holds only an entry whose identity the ledger recorded as removed
- **THEN** retention unlinks that artifact, keeps the count and byte caps, and reports zero retained absent-entry artifacts

#### Scenario: Acknowledged but unremoved entry is still preferred
- **WHEN** 32 present-only retired artifacts fill the count budget and an older artifact holds an entry the ledger acknowledged and never removed
- **THEN** retention keeps that artifact in place of one present-only artifact and reports one retained absent-entry artifact

#### Scenario: Classification follows the live file's target
- **WHEN** a USER.md or failures.md snapshot holds an entry absent from that live file
- **THEN** the entry is compared under `user` or `failure`, not `memory`, so an unrecorded removal stays absent and a recorded one is reconciled

#### Scenario: A linked store file keeps its own target
- **WHEN** USER.md is a symlink whose target has a different basename
- **THEN** retention still compares that file's entries under `user`, because the target is passed down from the caller rather than derived from the resolved path

#### Scenario: A stale marker keeps copies
- **WHEN** the ledger marker names an identity whose newest record may not have landed
- **THEN** retention treats that identity's absence as unexplained and keeps the artifact, and the report shows the stale scope

#### Scenario: Hard age limit still removes absent-entry artifact
- **WHEN** a retired or conflict artifact older than 30 days contains an entry absent from the live file
- **THEN** retention unlinks it, reports it as dropped, and keeps the existing age guarantee

#### Scenario: Byte budget preference keeps caps
- **WHEN** large retired artifacts exceed 64 MiB and an older absent-entry artifact fits only by replacing one present-only artifact
- **THEN** retained bytes stay at or below 64 MiB, the absent-entry artifact remains, and counts report the preference

#### Scenario: Live file is never resurrected or rewritten
- **WHEN** an absent-entry artifact is retained by write-time pruning or maintenance sweep
- **THEN** live target bytes are unchanged and no entry is added

#### Scenario: Deliberate removals cannot be distinguished (known limitation)
- **WHEN** an entry left the file through an external editor or its ledger record was dropped by rotation and an older artifact still contains it
- **THEN** retention cannot distinguish that entry from a loss and may favor the artifact

#### Scenario: No live file keeps existing pruning
- **WHEN** a dormant store has no live target file and excess artifacts
- **THEN** existing count, byte, and age retention applies and no memory file is created

### Requirement: Performance, lazy startup, and content-safe timing
Publication and maintenance SHALL add no runtime dependency and no I/O at module import, store construction, lazy startup, or prompt rendering. A mutation SHALL write only its entry-ledger lines, and only when it added or removed an entry. Artifact contents SHALL be read only when retention would unlink or swap a candidate, bounded by existing retention byte limits. Timing output SHALL report labels, counts, and durations only, never entry text.

#### Scenario: Lazy startup and successful mutation add no sidecar
- **WHEN** lazy startup runs and then a successful mutation adds one entry
- **THEN** startup reads no memory file, database, ledger, or artifact
- **AND** the mutation creates no file beyond its recovery artifact, ledger key/lines, and stale marker when an append fails

#### Scenario: Artifact bytes are read only for retention decisions
- **WHEN** artifacts are within age, count, and byte limits and a mutation succeeds
- **THEN** retention does not read artifact contents, and content reads occur only for candidates being unlinked or swapped, skipping entries above the existing 64 MiB cap

#### Scenario: Timing output carries no content
- **WHEN** `PI_TIMING=1` runs a conflict and an absent-entry retention sweep with a unique entry marker
- **THEN** any timing lines match `[pi-hermes-memory timing] <label>: <ms>ms`, and logs, results, and failure records contain no marker text
