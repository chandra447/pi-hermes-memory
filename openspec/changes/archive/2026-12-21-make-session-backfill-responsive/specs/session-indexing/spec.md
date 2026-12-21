## MODIFIED Requirements

### Requirement: Backfill scheduling
The extension SHALL defer preflight and discovery with a zero-delay timer, refusing duplicate scheduling while active. Preflight errors SHALL notify warning `⚠️ Session backfill check failed: <message>`. Incremental passes SHALL process up to 50 files with cutoff and exclusions applied, record completion only on error-free drain, notify warning `⚠️ Session backfill failed: <message>` on error without rejecting, and reset state.

#### Scenario: Backfill deferred and completes
- **WHEN** an unindexed session exists and scheduling is captured before the callback runs
- **THEN** scheduling returns true, nothing is indexed synchronously, and running the callback indexes the session

#### Scenario: No work means no schedule
- **WHEN** the preflight returns false
- **THEN** the deferred check completes quietly without scheduling an import pass

#### Scenario: Limit reached does not mark completion
- **WHEN** the incremental pass returns `reachedLimit: true`
- **THEN** the completion timestamp is not written

#### Scenario: Indexing failure is reported
- **WHEN** the scheduled pass throws `boom`
- **THEN** the promise resolves, state resets, and a warning containing `Session backfill failed: boom` is emitted

#### Scenario: Retention cutoff forwarded
- **WHEN** deferred discovery runs with a retention cutoff and the preflight returns false
- **THEN** the cutoff is passed to the preflight and no indexer pass runs

### Requirement: Backfill notifications and waiting
The extension SHALL notify `🧠 Session backfill complete: <indexed> indexed, <skipped> skipped, <messages> messages` once at drain, with optional suffixes ` (<n> file error(s))` and ` (<n> non-session files skipped)`, warning on errors and info otherwise. Shutdown SHALL wait at most 5000 ms.

#### Scenario: Limit reached notification is a warning
- **WHEN** a capped pass cannot schedule its continuation because of an operational failure
- **THEN** the user receives a warning that the startup limit was reached and history remains incomplete

#### Scenario: Intermediate limit
- **WHEN** a pass hits its limit with more work pending
- **THEN** progress continues without a completion notification or warning

#### Scenario: Shutdown wait timeout
- **WHEN** backfill fails to settle during shutdown
- **THEN** the wait ends within 5000 ms and no further pass starts

## ADDED Requirements

### Requirement: Responsive history discovery
Startup SHALL defer directory enumeration and eligibility checks until after returning control, yield during discovery even for skipped files, and report discovery counts without percentages until totals are known. Interactive progress SHALL refresh within one second of new progress without repeated notifications.

#### Scenario: Cold library
- **WHEN** 10,000 eligible files exist at startup
- **THEN** the prompt can accept input before enumeration finishes and progress advances during indexing

#### Scenario: Warm library
- **WHEN** all discovered files match their checkpoints
- **THEN** foreground events run during discovery and no unchanged file is reparsed

### Requirement: Continuous bounded catch-up
One owner per index SHALL process successive newest-first passes of at most 50 files, yielding to foreground work between batches. Only a successful drain SHALL mark completion. Stopping SHALL preserve published checkpoints.

#### Scenario: More than one pass
- **WHEN** 101 changed sessions are eligible
- **THEN** all become searchable without restarting and completion is recorded only after the final pass

#### Scenario: Interrupted import
- **WHEN** Pi closes after a committed file and during the next file
- **THEN** restart skips the unchanged committed file and imports the unfinished file without duplicate rows

#### Scenario: Concurrent imports
- **WHEN** two sessions and a compatible manual import request the same history
- **THEN** only one import runs at once and the manual request retains full import semantics including damaged-file retries

#### Scenario: Different history roots
- **WHEN** the manual sessions directory differs from the startup directory
- **THEN** the manual import processes its own root without racing the startup writer

### Requirement: One history owner across processes
Pi sessions sharing an index SHALL elect one history importer before enumeration. Followers SHALL reuse compatible results silently, retain access to committed history and live indexing, and allow one eligible successor to resume after owner loss. Former owners SHALL NOT publish rows or completion after takeover.

#### Scenario: Concurrent cold starts
- **WHEN** five Pi processes open the same index and history scope while the first import is running
- **THEN** one process enumerates history and the others can search and index live messages without contention warnings

#### Scenario: Lost history owner
- **WHEN** the importer exits after publishing a file and two followers attempt takeover
- **THEN** one resumes outstanding files and the committed messages appear once

#### Scenario: Suspended importer returns
- **WHEN** the previous importer resumes after another process has taken ownership
- **THEN** it cannot publish stale rows, counters or completion
