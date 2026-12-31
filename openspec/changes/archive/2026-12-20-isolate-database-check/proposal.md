## Why

Opening a large SQLite database stalls Pi's main event loop while the deferred startup integrity check walks the whole file, so timers, tool calls, and shutdown wait behind an unrelated scan.

Tier: full. Capabilities: `memory-store`, `extension-lifecycle`. Not breaking.

## What Changes

- Run the deferred startup `quick_check` for file-backed databases on a separate worker thread with its own read-only connection. The worker is created only after the first database open, only when `quickCheckOnOpen` is enabled for that open, and its module/thread API is loaded lazily so extension load and lazy startup stay I/O-free and fast.
- Fence every scan to the database generation that scheduled it. Close, reopen, and recovery invalidate older generations; stale results cannot trigger recovery, quarantine a replacement database, or act after close. Recovery waits for the scan connection to close before moving files.
- Treat busy or locked SQLite results as contention, never as corruption or worker failure: the startup scan defers with a bounded retry schedule instead of recovering or falling back synchronously.
- Require confirmed SQLite corruption before destructive recovery: busy results, persistent I/O errors, worker failures, and health-probe non-corruption errors leave the database and recovery state untouched.
- Terminate or cancel the worker on close, recovery, and session shutdown. Close detaches a cancelled scan synchronously so an immediate reopen schedules a fresh scan, skips the explicit WAL truncation checkpoint while a worker is terminating, and never blocks on synchronous rename retries. The worker never keeps the process alive after close. A worker that cannot start or dies before reporting falls back to the existing deferred main-thread scan so confirmed corruption recovery is not lost; lock contention and non-corruption errors do not quarantine.
- Preserve `quickCheckOnOpen`, public `DatabaseManager` method signatures, default busy-timeout behavior, settings semantics, recovery strategies, and the existing `PI_TIMING` `database.quick-check` timing label. The worker exchanges only integrity status and failure summaries, never rows or stored content.
- Add the two synchronous store APIs required by indexing: an exported SQLite busy-error classifier (`isDatabaseBusyError`) covering result codes, Node extended codes, and lock messages while excluding corruption/closed errors, and `DatabaseManager.withBusyTimeout` for a scoped `PRAGMA busy_timeout` that restores the previous value in `finally` only on the same open handle.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `memory-store`: adds off-event-loop startup scan behavior, generation fencing, contention deferral, scan timing/privacy, busy classification, and scoped busy timeout.
- `extension-lifecycle`: adds worker lifecycle, lazy startup, and shutdown behavior for the database integrity scan.

## Impact

- **Code**: `src/store/db.ts` and new plain-ESM worker `src/store/db-integrity-worker.mjs`. The Main agent owns the `openspec/code-map.yaml` mapping, CI, changelog, and README wording.
- **Tests**: new isolated `tests/store/db-integrity-worker.test.ts`; existing test files stay unchanged. Tests cover non-blocking scans, worker-detected recovery, concurrency deferral, stale generations, close/termination, fallback, lazy startup, timing/privacy, read-only WAL without SHM, busy classification, and scoped busy timeout on Node and Bun.
- **Dependencies**: none. Uses built-in `node:worker_threads`, `node:sqlite` on Node, and `bun:sqlite` on Bun when `node:sqlite` is unavailable.
- **Performance**: no eager worker creation or thread-module load at Pi startup; event-loop lag during a large scan is bounded, and the existing Pi loader budget (+15%) still applies.
- **Runtime**: Node uses `node:sqlite`; Bun lacks `node:sqlite` and uses `bun:sqlite`, with documented worker/read-only WAL behavior and fallback to the deferred main-thread scan.

## Out of scope

- Changing the schema, recovery strategies, circuit breaker, recovery messages, lock format, or database path.
- Changing `quickCheckOnOpen`'s default, type checking, or when its value is sampled.
- Changing operation-time corruption recovery, SQLite busy defaults, or retry policy outside the startup scan.
- Running operation-time corruption checks or other PRAGMAs off the event loop.
- Incremental/chunked `quick_check`, scanning in-memory databases, or adding runtime dependencies.
- Changing `PI_TIMING` labels, log format, or adding telemetry.
