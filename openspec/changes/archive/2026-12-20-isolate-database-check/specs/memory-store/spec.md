## ADDED Requirements

### Requirement: Deferred startup integrity scan runs off the event loop
After a file-backed database opens with `quickCheckOnOpen` enabled, its deferred startup `quick_check` SHALL run on a separate worker using a read-only connection while the main event loop stays responsive. Opening SHALL return before the scan completes, and detected corruption SHALL use existing recovery so recovery records and next-open behavior stay unchanged.

#### Scenario: Startup scan leaves the main event loop free
- **WHEN** a file-backed database opens with the startup scan enabled and a large scan is pending
- **THEN** opening returns before the scan finishes, a scheduled main-thread timer runs before the scan completes, and the scan records its integrity outcome

#### Scenario: Detected startup corruption still recovers
- **WHEN** the deferred startup scan finds corruption for the current open generation
- **THEN** existing recovery quarantines and rebuilds or recreates the database, records the last recovery, and the next open starts a fresh scan

#### Scenario: Disabled startup scan starts no worker
- **WHEN** `quickCheckOnOpen` is false before the database opens
- **THEN** no scan worker starts, no recovery is recorded, and reads and writes still work

#### Scenario: Unavailable worker falls back without losing recovery
- **WHEN** the scan worker cannot start or exits before reporting for the current open generation
- **THEN** the deferred main-thread scan still runs and detects corruption through the same recovery path

#### Scenario: Read-only scan opens a WAL database without SHM
- **WHEN** a WAL database with committed frames is opened read-only by the scan worker while its SHM sidecar is absent and the directory is writable
- **THEN** the scan opens the database, passes `quick_check`, and does not require a write connection

### Requirement: Startup scans cannot outlive their database generation
Each database open SHALL carry a generation. Closing, reopening, or recovering SHALL invalidate earlier generations so a pending scan result from an older generation is discarded before any recovery, cannot quarantine or modify a newer database, and cannot act after close.

#### Scenario: Stale scan result cannot recover a reopened database
- **WHEN** a scan is pending, the database closes and reopens, and the earlier scan then reports corruption
- **THEN** the earlier result is ignored, the reopened database remains untouched, and only the current generation can record recovery

#### Scenario: Close terminates an active or scheduled scan
- **WHEN** close runs while a startup scan is scheduled or running
- **THEN** the scheduled scan is cancelled or its worker is terminated, the startup-wait promise settles, and no scan work remains for that generation

#### Scenario: Recovery waits for the scan connection to close
- **WHEN** the current startup scan reports corruption
- **THEN** its read-only connection closes before recovery starts and destructive file moves never race an open scan handle

### Requirement: Startup scan contention is deferred, not recovered
Busy or locked SQLite startup-scan results SHALL use a bounded deferred retry and SHALL not trigger corruption recovery, quarantine, or synchronous fallback. When retries are exhausted, the scan SHALL settle without recording recovery while operation-time recovery remains enabled.

#### Scenario: Busy scan defers without recovery or fallback
- **WHEN** a worker scan reports `SQLITE_BUSY` or `SQLITE_LOCKED` for the current generation and a later retry succeeds
- **THEN** no recovery is recorded, no synchronous fallback scan runs, and the scan settles after the deferred retry

#### Scenario: Exhausted busy deferral leaves recovery to operations
- **WHEN** every bounded retry still reports lock contention
- **THEN** the scan settles without quarantining the database or recording recovery, and later operations still use normal corruption recovery

### Requirement: Startup scan timing and content privacy
The startup scan SHALL use only the existing `PI_TIMING` switch and the `database.quick-check` label, recording one duration on the main process per scan including any recovery it triggers. Worker messages SHALL carry only integrity status and failure summaries, never rows, memory text, session text, or query results.

#### Scenario: Timing label is emitted once on the main process
- **WHEN** `PI_TIMING` timing is enabled and a startup scan completes cleanly or triggers recovery
- **THEN** exactly one `database.quick-check` duration line is emitted

#### Scenario: Worker messages exclude stored content
- **WHEN** a worker scan reports a failure on a database containing distinctive memory and session text
- **THEN** the reported failure and timing output contain no stored memory or session content and only integrity status or failure summary crosses the boundary

### Requirement: SQLite busy classification and scoped busy timeout
SQLite busy classification SHALL treat `SQLITE_BUSY` and `SQLITE_LOCKED` result codes, Node SQLite extended codes, and database is locked or table is locked messages as busy while excluding corruption and closed-database errors. Startup scans SHALL reuse this classification. A synchronous operation SHALL be able to run under a temporary `busy_timeout` that restores the previous value in a finally path, without restoring it onto a closed or replaced handle and without changing the default.

#### Scenario: Busy codes and messages classify as busy
- **WHEN** errors carry `SQLITE_BUSY` or `SQLITE_LOCKED` primary or extended codes, or database is locked or table is locked messages
- **THEN** busy classification is true, while corruption, non-database, and closed-database errors are not busy

#### Scenario: Scoped busy timeout restores the previous connection value
- **WHEN** a synchronous operation runs with a temporary busy timeout and succeeds or throws
- **THEN** the connection's prior busy timeout is restored on the same open handle and the default remains unchanged

#### Scenario: Scoped busy timeout skips restoration on a replaced or closed handle
- **WHEN** the operation closes or replaces the database handle before returning or throwing
- **THEN** restoration does not run against the closed or replacement handle and the replacement's connection state stays unchanged
### Requirement: Only confirmed corruption triggers recovery
Startup scans, fallback scans, and recovery health probes SHALL trigger destructive recovery only for confirmed SQLite corruption. Persistent non-corruption failures such as I/O errors SHALL settle or propagate without quarantining the database, recording a recovery, or writing recovery circuit state.

#### Scenario: Non-corruption fallback error leaves database untouched
- **WHEN** the scan worker fails and the deferred fallback scan reports a non-corruption I/O error
- **THEN** no recovery runs, no recovery state or quarantine files are created, and the database remains readable

#### Scenario: Health probe I/O error does not quarantine
- **WHEN** the recovery health probe reports a non-corruption I/O error
- **THEN** the error propagates without quarantining the database, recording a recovery, or writing recovery state

### Requirement: Close with an active scan worker does not block
Closing while a startup scan worker is active SHALL synchronously detach that scan, terminate the worker without blocking on its database lock, and skip the explicit WAL truncation checkpoint for that close. An immediate reopen SHALL schedule a fresh scan for its own generation, and a close without an active scan worker SHALL still truncate the WAL.

#### Scenario: Close skips checkpoint and returns promptly with active worker
- **WHEN** close runs while a startup scan worker is active
- **THEN** the cancelled scan is detached synchronously, the worker is terminated without a checkpoint wait, and close returns promptly

#### Scenario: Immediate reopen schedules a fresh scan
- **WHEN** a caller closes while a scan worker is active and immediately calls getDb again
- **THEN** the reopened generation starts its own scan independently of the terminating old worker

#### Scenario: Normal close without active worker still truncates WAL
- **WHEN** close runs with no active scan worker
- **THEN** the explicit WAL truncation checkpoint still runs as before
