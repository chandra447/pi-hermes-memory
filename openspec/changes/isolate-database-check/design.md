## Context

`DatabaseManager.open()` schedules `PRAGMA quick_check` on `setTimeout(0)` and runs it synchronously on the main connection. `quick_check` walks every page, so a large database stalls Pi's event loop, timers, tool calls, and shutdown for the duration of the scan. The scan is deferred, not off-thread.

Pi loads TypeScript through jiti on every start. Lazy mode must do no I/O and open no database until first use. `src/store/db.ts` is imported at extension load, so adding a static `node:worker_threads` import there would tax every start.

## Goals / Non-Goals

Goals: keep the startup check off the main event loop for file-backed databases; preserve startup recovery, disabled settings, timing, lazy startup, and all public `DatabaseManager` methods; never let a stale scan corrupt a newer database or leak a worker; keep lock contention distinct from corruption and worker failure; add the busy classifier and scoped busy timeout required by indexing; work on Node and Bun without dependencies.

Non-Goals: schema or recovery strategy changes, operation-time PRAGMA offloading, chunked `quick_check`, new config keys, or changing `PI_TIMING` format.

## Decisions

### Worker shape and lazy loading

- Add `src/store/db-integrity-worker.mjs`, plain ESM that runs directly in a worker without the TypeScript loader. It receives `{ dbPath }` via `workerData`, opens that file read-only with the runtime's SQLite driver, sets `busy_timeout = 0` so contention returns promptly to the manager, runs `PRAGMA quick_check`, closes the connection before posting, and posts only `{ status: 'ok' }`, `{ status: 'corrupt', messages: string[] }`, or `{ status: 'error', code?, errcode?, message }`. It never posts rows, memory text, session text, or query results, and never logs timing.
- `src/store/db.ts` imports `node:worker_threads` lazily inside the scheduled scan start, not at module load, and creates the worker with `execArgv: []` so Pi's loader flags are not inherited by a plain `.mjs` worker. Scheduling happens only after a successful file-backed open with `quickCheckOnOpen` enabled. No worker is created at extension load, in lazy mode before first use, or when the setting is false.
- The worker selects `node:sqlite` when the builtin is available (Node >= 22.19) and `bun:sqlite` otherwise (current Bun has `node:worker_threads` but no `node:sqlite`). Read-only open uses the driver's spelling: `DatabaseSync(path, { readOnly: true, timeout: 0 })` on Node and `new Database(path, { readonly: true, readwrite: false, create: false, strict: true })` on Bun. It sends only an error code/number/message summary to the manager.
- Read-only WAL without SHM: both Node `node:sqlite` and Bun `bun:sqlite` open a WAL database read-only when `-shm` is absent and the directory is writable, recreating the SHM coordination file; a copied database with committed WAL frames scans successfully. If a read-only open fails, that is a worker error, not corruption: a non-busy error falls back to the main-thread scan, while a busy/locked error defers.
- Bun limitations: Bun 1.3 has no `node:sqlite` and uses `bun:sqlite`; `node:worker_threads` supports plain `.mjs` workers with `workerData` and `parentPort`. Older or restricted runtimes where worker creation/import fails use the existing deferred main-thread fallback. Tests exercise the worker path on Node and Bun.

### Generation fence and lifecycle

- `DatabaseManager` owns a monotonic generation counter. Each open captures the generation, opened handle, and sampled `quickCheckOnOpen` value in one scan record. `close()`, `recoverFromCorruption()`, and every new open invalidate older generations before any filesystem work.
- Only a result whose generation is still current, whose handle is still `this.db`, and whose manager is not closed may recover or schedule a retry. Stale messages, errors, and exit events are detached and ignored. After a stale result is discarded, the current generation's own scan or fallback remains responsible for recovery.
- `close()` stays synchronous and idempotent: it increments the generation, clears a scheduled timer, detaches a cancelled scan from the manager synchronously so an immediate reopen can schedule its own scan, calls `terminate()` plus `unref()` on an active worker, and tracks the termination promise. `waitForStartupIntegrityScan()` awaits the measured scan promise and any tracked worker termination, so it settles after close instead of hanging. When an active worker is terminating, `close()` skips the explicit WAL truncation checkpoint so it cannot block the main thread waiting on the worker's lock; a close without an active worker keeps the existing checkpoint and handle close order.
- Normal scan completion waits for the worker's `exit` event (the worker closes its connection before posting), so recovery and destruction never race an open scan handle. A corruption result for the current generation sets a recovering flag before calling existing recovery; `close()` inside recovery still invalidates the database but lets that scan settle after recovery finishes. If an explicit synchronous recovery runs while a worker is active, it terminates that worker before moving files. Renames are not retried synchronously: a permanent permission failure propagates immediately instead of blocking on sleep/Atomics wait.
- Fallback: if worker creation/import throws, the worker errors, or it exits without a result while the generation is still current, the manager schedules the existing deferred main-thread `quick_check` once for that attempt. A non-busy worker error or crash uses this fallback. A busy/locked result never uses fallback.
- Confirmed corruption gate: only a confirmed SQLite corruption result may trigger destructive recovery. A non-corruption fallback scan error settles without recovery, quarantine, or recovery-state output. The recovery health probe treats a corruption failure as unhealthy, but propagates any non-corruption error (such as persistent I/O failure) instead of letting it drive a rebuild or quarantine.

### Contention is bounded deferral

- Busy and locked results are classified only by the exported `isDatabaseBusyError` helper in `src/store/db.ts` (also reused by the FTS lock retry). The helper recognizes `SQLITE_BUSY`/`SQLITE_LOCKED` codes, Node numeric `errcode`/`errno` primary codes 5 and 6 including extended codes, and database/table locked messages, while excluding corruption and closed-database errors.
- When a worker reports a busy/locked error, or a fallback main-thread scan throws busy/locked, the scan does not call recovery, quarantine, or fall back synchronously. It schedules a bounded retry using private delays `[100, 500, 2000]` ms (at most three deferrals, then the scan settles without recovery). Operation-time `withCorruptionRecovery` still handles corruption later.
- `isDatabaseBusyError` and `withBusyTimeout` are synchronous store APIs for indexing. `withBusyTimeout` validates a finite non-negative integer, reads the current `busy_timeout`, sets the temporary value via `PRAGMA busy_timeout`, runs the operation, and restores the previous value in `finally` only when the manager still owns the same handle. Closing or replacing the handle skips restoration; the default timeout constant is unchanged.

### Settings, timing, and privacy

- `quickCheckOnOpen` is sampled when the scan is scheduled, preserving today's behavior: `setQuickCheckOnOpen(false)` before `getDb()` skips the scan; changing it after open does not retroactively cancel an already scheduled scan. Disabled opens never create a worker.
- Timing uses the existing `measureLifecycle` from `src/lifecycle-timing.ts` with the label `database.quick-check`. The main process records one duration per scheduled scan through worker termination, bounded retries, and any recovery, only when `PI_TIMING` enables timing. The worker emits no timing lines and no new environment switch exists.
- Worker messages and failure summaries are limited to integrity status and SQLite failure messages; no stored content crosses the boundary. Recovery error text keeps its existing format.

### Test seams

- Tests set only private fields through `(manager as any)` in the existing test style: `integrityScanWorkerUrl` can point at a temporary fixture `.mjs` worker to deterministically produce busy, delayed, or crashing results, and `startupIntegrityBusyDelaysMs` can be shortened. No public API or environment variable is added.
- New regression tests live in `tests/store/db-integrity-worker.test.ts`; existing test files are unchanged.

### Resource release

| Resource | Acquired | Released on success/error | Released on interruption/shutdown |
|---|---|---|---|
| Worker thread | Scheduled scan start for current generation | Listener cleanup on exit; `terminate()`/`unref()` on cancellation or fatal startup error | `close()` detaches synchronously, clears timer, terminates/unrefs active worker, skips checkpoint while it terminates, and tracks termination; `waitForStartupIntegrityScan()` awaits it |
| Worker SQLite connection | Worker start, read-only | Worker closes it before posting result | Worker termination or normal exit; startup recovery runs only after exit |
| Main SQLite handle | Existing `getDb()` | Existing `close()`/`recoverFromCorruption()` behavior unchanged | Existing shutdown close; generation invalidated before handle close |
| Timing measurement | Main scan schedule when `PI_TIMING` on | Logged once in `measureLifecycle` after scan/retries/recovery | Same path when close cancels scan; never hangs |

## Risks / Trade-offs

- **Runtime differences:** Bun has no `node:sqlite` and uses `bun:sqlite`; worker ESM support works in current Bun but older runtimes may differ. Any worker startup/import failure falls back to the deferred main-thread scan, so recovery is not lost. Tests run on Node and Bun.
- **Stalled worker cannot be interrupted mid-query:** a long `quick_check` finishes or is terminated by the runtime. Generation fencing ignores stale results, and startup recovery waits for exit asynchronously. Explicit synchronous recovery while a worker is active terminates it but does not retry blocking renames; a permanent filesystem sharing or permission failure propagates instead of waiting on the main thread.
- **Bounded contention deferral:** persistent lock contention longer than the retry window leaves startup recovery to operation-time recovery; the scan does not quarantine on contention. Non-corruption I/O errors from fallback scans or health probes also never quarantine a healthy database.
- **Worker startup cost:** creating a thread per open adds a few milliseconds after open returns. It is deferred and off the critical startup path; no work occurs when the setting is false or in lazy mode before first use.
- **Race with other processes:** the read-only scan can observe another process's recovery. Existing recovery lease and healthy-database reuse paths apply, and generation fencing prevents action after local close/reopen.
- **Timing semantics change:** `database.quick-check` now measures wall time from schedule through worker completion/retries/recovery, not only synchronous main-thread execution. The label and env switch are unchanged.
- **Close with active worker:** skipping the explicit checkpoint when a scan worker is terminating may leave WAL bytes for the next open to recover; normal close without an active scan worker still truncates WAL. Immediate reopen always schedules a new-generation scan because cancellation detaches synchronously.

## Migration Plan

No data or config migration. Land the new isolated tests first, then the worker file, then `db.ts` integration and busy APIs, then run the affected suite on Node and Bun plus the loader benchmark. The Main agent adds the code-map mapping, README, CI, and changelog updates. Reverting removes the worker file and restores the deferred main-thread scan without touching user data.
