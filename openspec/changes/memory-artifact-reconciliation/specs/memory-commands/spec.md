## ADDED Requirements

### Requirement: `/memory-reconcile` reports snapshot-only entries
The extension SHALL register `/memory-reconcile` to scan the global and project memory stores, classify every snapshot-only entry with the entry ledger, and notify a read-only report. Trailing whitespace-separated arguments SHALL be treated as archive files or directories searched for a copy of an entry. The command SHALL never modify a memory file, snapshot, or ledger.

#### Scenario: Classification and totals
- **WHEN** a store has a snapshot entry that is live, one the ledger recorded as removed, one it acknowledged without removing, and one with no record
- **THEN** the report shows `Snapshot-only entries: 3`, `Removed deliberately (recorded): 1`, `Unaccounted (acknowledged, no recorded removal): 1`, and `Unknown provenance: 1`
- **AND** it lists the unaccounted entry with its store label, target, and the snapshot file name

#### Scenario: Nothing unaccounted
- **WHEN** every snapshot-only entry was recorded as removed or has no ledger record
- **THEN** the notification uses info severity and states `No unaccounted entries`

#### Scenario: Archive lookup
- **WHEN** an argument names a file or directory holding a snapshot-only entry
- **THEN** the report counts and marks that entry as recoverable from an archive
- **AND** an unreadable archive path is reported without failing the command

#### Scenario: Read-only
- **WHEN** the command runs
- **THEN** memory files, snapshot artifacts, and the ledger keep their bytes

#### Scenario: Failure notification
- **WHEN** the scan throws
- **THEN** the command notifies with error severity prefixed `❌ Memory reconcile failed:`
