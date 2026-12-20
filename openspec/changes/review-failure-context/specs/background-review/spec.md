## ADDED Requirements

### Requirement: Review prompts include scoped failure memories
Both background review transports SHALL include an existing failure memories section containing global failure entries and entries scoped to the active project, excluding entries from other projects. With no active project, only global entries SHALL appear, and an empty failure store SHALL add no section.

#### Scenario: Both transports include failure entries
- **WHEN** a background review runs through the direct transport and another runs through the subprocess transport with failure entries present
- **THEN** both prompts contain the existing failure memories section with the entries

#### Scenario: Failure entries stay scoped to global and active project
- **WHEN** the failure store has global entries, entries for the active project, and entries for another project and a review prompt is built
- **THEN** the prompt includes the global and active-project entries and excludes the other project's entries

#### Scenario: Empty failure store adds no section
- **WHEN** the failure store has no entries
- **THEN** both review prompts contain no existing failure memories section

### Requirement: Review failure memories fit a whole-entry recent-first budget
The existing failure memories section SHALL select whole entries within a 2,000-character budget, preferring the most recent entries first and omitting any entry that would exceed the remaining budget without truncating it.

#### Scenario: Budget keeps the newest whole entries
- **WHEN** eligible failure entries together exceed 2,000 characters and one entry is larger than the whole budget
- **THEN** the section contains the newest entries that fit whole in newest-first order and omits the oversized entry and any entry that no longer fits

### Requirement: Review failure memories are scanned, fenced, and fresh
Failure entries SHALL be read from disk before each review and fall back to cached entries when that read fails. The read SHALL NOT change cached store state or the frozen system-prompt snapshot. Entries SHALL pass content scanning before injection and be wrapped in `memory-context` fencing with the persistent-memory notice.

#### Scenario: Unsafe entries are omitted and safe entries are fenced
- **WHEN** the failure store contains an entry matching a blocked content-scan pattern and a safe entry
- **THEN** both review prompts contain the safe entry inside a `memory-context` fence and omit the blocked entry

#### Scenario: Another writer's failure appears without unfreezing the snapshot
- **WHEN** a second store instance writes a failure after the parent store loaded and a review prompt is then built from the parent store
- **THEN** the review prompt includes that failure and the parent store's rendered system-prompt snapshot is unchanged

#### Scenario: Disk read failure falls back to cached failures
- **WHEN** reading failure entries from disk fails and cached failure entries exist
- **THEN** the review prompt includes the cached entries
