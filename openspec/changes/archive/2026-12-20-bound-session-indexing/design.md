## Context

Pi loads this extension from TypeScript source on every start (`jiti`), runs handlers as Promises on the UI event loop, and shares one `sessions.db` across concurrent Pi sessions. Today live indexing calls `indexLiveSession` synchronously: it reads and parses the entire session JSONL on every `message_end`, then writes in one transaction on a connection whose `busy_timeout` is 5000 ms. Another session writing the same database can freeze the UI for up to 5 s, after which the same indexing fails with `database is locked` (#315). The first-line sniff is also stricter than the parser: a complete but malformed first line makes a real session permanently invisible, and a session-typed header missing fields demands a backfill on every startup with no stamp (#269).

Effect is already the orchestration layer for timed/indexing callbacks; SQLite, filesystem reads and parsing remain plain TypeScript. This change preserves every synchronous export and all public API, config keys, file formats, storage paths and message text. It adds async production paths, bounded streaming/checkpointing, and a three-way file classifier.

## Goals / Non-Goals

- Bound event-loop blocking: at most 25 ms per SQLite write lock wait, yields during reads/writes, and no whole-file/whole-line buffering.
- Make appends proportional to appended bytes; detect unsafe file changes (including same-size edits that restore mtime) and config projection changes, then rebuild rather than retain stale rows.
- Recover damaged-first-line sessions while keeping unchanged failures from looping forever or consuming backfill slots; blank and non-session-first-line files stay artifacts.
- Never record parse failures or discard existing rows on busy, closed, abort, or I/O errors.
- Preserve: lazy startup (no I/O on import or unused `session_start`), `session-start` backfill deferral, 50 ms live-index delay and coalescing, 5000 ms shutdown waits, corruption single retry, `PI_TIMING` labels, existing warning/error text, and synchronous entry points.

Non-goals: async SQLite/driver replacement, worker threads/child processes, hand-written JSON grammar, schema migration, or strong integrity proof without reading the full prefix.

## Decisions

### Reuse and attribution

`contrib228` (JY Zhao; commits `5bcd976`, `27362f7`, `03ababb`, head `23de5c7`) already worked out chunked streaming with `stream-json`, bounded text head/tail retention, a per-file checkpoint in `extension_metadata`, validation of concurrent appends, and mutation discard. Reuse that design and `stream-json` usage (pinned dependency in `package.json`/lock, loaded on first parse, not at module import) and adapt to current `main`; do not copy old code blindly. Differences:

- `stream-json` is loaded lazily on first parse (no import-time cost or lazy-startup I/O). Keep the branch's `BoundedText` two-ended truncation behavior and existing 100 KiB notice/format contract. No hand-rolled JSON grammar.
- Preserve current features absent from that branch (custom user-message projection via `userMessageFromEntry`, thinking/tool_result exclusion, BOM handling, `isSessionFile` behavior, projection keys, current corruption recovery, Effect boundaries).
- Add ctime, projection key, failure-record rules, no-discard-on-operational-error, partial-row cleanup, and shutdown async API. Keep attribution comments in new modules naming the `contrib228` origin.

### Bounded streaming parser (`src/store/session-stream.ts`, `session-parser.ts`)

- Add `stream-json` (1.9.1, per #228) to `package.json`/lock, loaded lazily on first parse via `createRequire`/dynamic import helper. Never import it at module top.
- Read in 64 KiB chunks from a single file descriptor opened inside the generator and closed in `finally` on completion, throw, or early `return()`. Split records by newline; strip a UTF-8 BOM only at offset 0; do not emit a partial trailing line or a malformed completed line. Decode chunks with the streaming tokenizer so split multibyte UTF-8 never produces replacement characters.
- Adapt bounded token projection from `contrib228`: use `stream-json` with `packValues:false`/`packKeys:false`; materialize only `type`, `id`, `cwd`, `timestamp`, `customType`, message `role`, `content` text blocks, tool-call names, and minimal custom-message fields. Skip ignored branches (`thinking`, `tool_use` inputs, `tool_result`, media data) without materializing them.
- Bound each retained string and message content to existing limits (100 KiB content with the existing `\n... (truncated, <n> chars total)\n` suffix split across head/tail; 1,024 tool names; numeric IDs/timestamps only where existing parser accepted them and normalized to strings where existing behavior did). Native string content preserves leading/trailing whitespace exactly like the synchronous parser; array text blocks join and trim. Large single records cannot exhaust heap.
- Scalar identity fields (`id`, `timestamp`, `cwd`, session fields) are bounded to 64 KiB and overflow invalidates that record instead of truncating to an alias. Tool names/custom types must not alias: configured custom types are compared exactly using the configured maximum length (supporting types >4096 chars), and an over-limit custom type never matches a prefix. Long distinct message ids remain distinct.
- Preserve custom user-message projection via the same path as live snapshots; preserve BOM, malformed-line skip, blank-line ignore, and partial-tail retry. Parse I/O errors propagate; only clean EOF with no valid session header is "no session" (eligible for a failure record).
- Exports: synchronous `parseSessionFile` and `parseMessageEntry` stay exported with current signatures/results (draining the generator synchronously). Add `classifySessionFile` (three-way) in `session-parser.ts`; leave `isSessionFile` with its existing strict true/false contract.

### File classification and damaged-file containment (#269)

`classifySessionFile(path)` uses the existing 4 KiB first-line sniff, strips BOM, and returns:

- `non-session`: empty/blank file; first line parses to a non-object or an object whose `type` is not `"session"`. Blank and non-session-first-line files remain artifacts, are skipped/counted as `nonSessionSkipped`, record no failure, and never trigger backfill.
- `session`: first line parses to an object with `type === "session"` and truthy `id`, `cwd`, `timestamp`.
- `damaged`: unparseable first line (with or without a newline), first line exceeding the sniff window, or a `session`-typed object missing required header fields.

Indexing paths use the classifier:

- `session` and `damaged` candidates go to the parser so a later valid session header can be recovered (family A) or a missing header reported as an error (family B). Parsing finds the header anywhere in the file, matching current `parseSessionFile` behavior.
- Full `/memory-index-sessions` import processes every `session`/`damaged` candidate and reports `Failed to parse: <file>` when a clean parse yields no session; it forces a full parse (see checkpoint force rule).
- Write an `extension_metadata` failure record (`session-index-failure-v1:<path>` `{size, mtimeMs}`) ONLY when the parser reaches clean EOF with no session. I/O/read errors, abort/cancellation, busy/locked, closed-database and other operational failures NEVER record a failure and never suppress retry.
- `needsBackfill` and `indexChangedSessions` treat an unchanged recorded failure as no work: not a backfill demand, not counted as processed/skipped, not limited by the 50-file startup cap, not re-parsed. A changed size/mtime (or missing failure record) retries; success deletes the record. First attempt still surfaces `Failed to parse: <file>`.
- `countSessionFiles` and manual preflight count `session` + `damaged` as session candidates; only `non-session` is reported as skipped non-session files.
- Cleanup: a full-scope scan removes failure records whose paths were not discovered; `pruneOldSessions` removes checkpoint records whose paths no longer have `session_files` rows. No schema migration.

### Checkpoints (`src/store/session-checkpoint.ts`, `session-indexer.ts`)

Use existing `extension_metadata` keys (opaque internal keys):

- Progress: `session-index-v1:<path>` stores JSON `{version:1, offset, size, mtimeMs, ctimeMs, ino, dev, projection, fingerprint, header}`. `offset` is the byte offset after the last complete newline-terminated record; `size` is the represented extent; `projection` is `dbManager.sessionProjectionKey`; `header` is the parsed session header (`id`, `project`, `cwd`, `startedAt`); `fingerprint` hashes bounded samples (up to 4 KiB each at start, midpoint and end of validated prefix, `node:crypto`). File identity uses `(dev, ino)` when nonzero, plus size/mtimeMs/ctimeMs.
- Failure: `session-index-failure-v1:<path>` stores `{size, mtimeMs}` only for clean-EOF damaged files with no session.

Validation before resuming: same device/inode (when meaningful), nondecreasing size, `offset <= size`, projection equals current `sessionProjectionKey`, indexed session row still exists, mtime/ctime match per validation rules, and prefix fingerprint matches. Any failure (including config projection changes) rescans from byte 0 and reprojects custom messages. Never checkpoint past the last complete record; partial tails retry.

Mutation fencing: capture stat (including ctimeMs) and fingerprint of starting extent before reading; scan only bytes up to starting size; after all batches re-stat and compare identity, size/mtime/ctime (growth allowed only when original extent samples still match), and before/after fingerprint of original extent. ctime plus samples detect same-size edits that restore mtime. Publish checkpoint and `session_files` metadata only after successful final batch and validation. If confirmed mutation/truncation/replacement is detected, in one transaction discard stale rows for affected session id(s), reset `message_count`, delete checkpoint and `session_files` row, and return no result so next pass rebuilds. Busy/closed/abort/I/O errors never discard existing rows and never record parse failures. Never publish a checkpoint for unscanned appended bytes. Committed batch rows inserted by an aborted/failed attempt are removed (only IDs inserted by that attempt; pre-existing rows kept) so no partial searchable rows remain when a handled failure returns.

Limit: bounded samples plus FS metadata including ctime detect normal same-size edits with restored mtime; an edit that also preserves ctime, identity and all sampled windows may be missed. Documented as a known limitation; manual full import recovers it.

### Batch writes, async scheduling, and yields

- New `session-indexer.ts` scan is a generator yielding after read chunks, at least every ~8 ms of parsing work, and after each write batch. Sync exports drain it without awaiting; async exports (`indexLiveSessionAsync`, `indexChangedSessionsAsync`, `indexAllSessionsAsync`, `indexSessionFromFileAsync`) drain with `setImmediate` yields (injected timers/clock seams preserved; no timers on module load).
- Write batches flush at most 64 messages or 512 KiB extracted text into a per-attempt `TEMP TABLE` (`session_index_stage_<pid>_<n>`, primary key `(session_id, id)`) on the scoped connection. Staging is synchronous per batch and never holds a main-database lock across an await; no staged row is searchable before publication.
- Atomic publication runs in one `withBusyTimeout(25ms)` transaction: revalidate file prefix on every busy retry, insert absent rows, update only `WHERE id=? AND session_id=?` so a reused id cannot move between sessions, delete custom rows outside the projection session-scoped, apply full-scan stale cleanup via staged ids (no unbounded in-memory seen set), write checkpoint/session_files/failure cleanup, commit, and only then mark committed/final status. A failed/aborted busy retry or transaction rollback leaves pre-existing rows and checkpoints untouched; the generator `finally` drops the TEMP table. No per-attempt live-row cleanup is needed because staging isolates writes.
- Pending messages before a session header are capped at one batch (64 messages or 512 KiB); overflow marks a restart after the header is found, re-reading from byte 0 with header known so data is preserved with bounded memory. Scan drivers always call `steps.return()` in `finally` and parser construction occurs inside fd cleanup so abort/busy/error paths never leak descriptors.
- Serialize async scans per database path in-process so two scans cannot race the same checkpoint; independent databases still scan independently. Cross-process races rely on SQLite transactions and idempotent ids; checkpoints validate before reuse.
- Async corruption recovery catches only `DatabaseManager.isCorruptionError`, calls public `recoverFromCorruption` once (current semantics: close/quarantine/rebuild/reopen), then retries from fresh `getDb()`; busy and closed errors do not enter recovery and no stale handle is reused. Sync behavior remains `withCorruptionRecovery`. Parsing I/O errors and abort propagate as operational errors.

### Busy timeout and deferred retries (#315)

- `DatabaseManager` (supplied by Main) adds `withBusyTimeout<T>(ms, operation): T` and `isDatabaseBusyError(error)`. Indexer write helper runs every write/checkpoint transaction inside `withBusyTimeout(25, fn)`. Wrapper sets `PRAGMA busy_timeout`, runs only sync code, restores prior/default in `finally`; default stays 5000 ms.
- `isDatabaseBusyError` is true for `SQLITE_BUSY`/`SQLITE_LOCKED` (including extended codes) or messages `database is locked`/`database table is locked`; false for corruption and closed-database errors. Busy errors go to retry, never corruption recovery; closed errors propagate and are suppressed by existing live reporter.
- Async live/backfill/manual scans retry a busy write attempt on bounded Effect schedule (at most 5 attempts, capped backoff, cumulative delay <= 2 s; tests inject short/zero delays with existing seams). Parsing already done is not restarted; retry wraps the failed write batch/checkpoint while checking cancellation. Exhaustion keeps existing warning text (`⚠️ Live session indexing failed: <message>`, `⚠️ Session backfill failed: <message>`, command `❌ Session indexing failed: <message>`); no warning on transient recovery. Non-busy errors are not retried. Busy/closed/abort never record failures or discard rows.
- Live handler: default `indexLiveSessionFn` becomes async; options stay compatible with sync test fakes. Delay uses existing injected `setTimeoutFn`/Effect seam. While a pass/retry is active `scheduleLiveSessionIndex` returns false but sets one coalesced catch-up flag; after active pass settles, one follow-up pass indexes changes that occurred during it before state resets. `closeLiveSessionIndex` sets closed and aborts active run via internal AbortController (optional state field; externally constructed test states still work); no new timer/retry after close. `waitForLiveSessionIndex` waits on the promise including delay/retry/catch-up, bounded 5000 ms.
- Backfill handler: default indexer becomes async; `measureLifecycle('session-backfill.callback', async ...)` awaits completion before clearing state/notifying; sync injected fakes awaited via `Promise.resolve`; cutoff/exclusions/cap/timestamp/notification behavior unchanged. `closeSessionBackfill(state)` sets closed and aborts the in-flight signal (passed to async incremental scanning) so shutdown stops retries/notifications and refuses new passes; shutdown waits bounded 5000 ms. Live close also skips an unstarted pending pass.
- Manual command `index-sessions.ts`: preflight counts use `classifySessionFile`; command awaits `indexAllSessionsAsync`, preserving summary/error text; DB closes in `finally`; async work checks closed state/open guard before writing.
- Shutdown: `src/index.ts` wiring owned by Main calls `indexSessionFromFileAsync(dbManager, sessionFile, { signal })` inside existing 5000 ms shutdown budget/open guard; timeout aborts signal, sets `databaseClosed`, closes DB. Closed errors suppressed.
- Sync entry points use `withBusyTimeout(25, ...)` and fail fast with current per-file error path; they do not spawn retries/timers.

### Lifecycle and resources

- File descriptors: scanner and fingerprint helpers own fd in `try/finally`; closing runs on completion, early return, exception, interrupt. No whole-file buffers/retained decoder state after iteration.
- Effect work/timers: each scheduled live/backfill pass is one `runAbortable` program with stored promise; timers released by clock sleep finalizers. Close aborts program (sleep/retry interrupted), resets `inProgress`/`promise`/coalesced flag in `finally`, leaves no timer. No unowned Promises.
- DB transactions: `BEGIN/COMMIT` with `ROLLBACK` on throw; statements scoped to one batch; transactions never span await/yield. On shutdown, wait <=5000 ms, abort signal, set closed/open guard, close DB; timed-out/aborted work gets closed/abort error, does not reopen or publish checkpoint, and closed errors are suppressed. Recovery closes old handles before reopen; no stale handle reused.
- Metadata: checkpoints/failure records bounded by discovered session files, cleared on repair/removal, checkpoints pruned with sessions.

## Risks / Trade-offs

- 25 ms busy timeout fails faster under sustained contention; bounded retries absorb short contention, exhausted retries keep same warning. Long-held locks surface sooner instead of freezing UI 5 s.
- Sampled fingerprints plus ctime may miss edits preserving ctime/identity/samples (known limitation); append-only is expected Pi behavior; manual full import forces rebuild.
- Streaming parser via `stream-json` adds a pinned runtime dep loaded lazily; token projection/custom parity is main correctness risk, pinned with fixtures comparing disk/snapshot and chunk boundaries.
- Checkpoint/failure metadata can become stale after crashes/deletions; validation/cleanup guards trust/growth.
- Timer responsiveness tests monitor bounded ceilings and injectable seams; low-heap subprocess for memory bound.
- Sync APIs still do CPU work and <=25 ms SQLite wait on caller thread; production handlers use async variants.

## Migration Plan

No schema/data migration. Existing `sessions.db` opens unchanged; missing checkpoints mean one full streaming rebuild (bounded, batched, yielding). Existing `session_files` rows remain for incremental skip; checkpoint validation also checks session row exists and projection matches. Rollback removes new `extension_metadata` keys harmlessly and restores sync paths without touching indexed rows.

## Verification / Guardrails

- Failure tests first per task; existing assertions unmodified.
- Cross-platform/Node/Bun: no network/temp only; new tests deterministic with injected seams; `stream-json` loaded lazily.
- Performance guardrails: small append reads < 64 KiB besides bounded stat/fingerprint reads; 8+ MiB single record parsed under constrained heap subprocess without OOM; event-loop timer ticks during giant async scan and held write lock; multiple write transactions for >64 messages / >512 KiB; `PRAGMA busy_timeout` remains 5000 after attempt, attempts <=25 ms; bounded retries (<=5, <=2 s); no recovery on busy/closed.
- Correctness guardrails: config projection change invalidates checkpoint; blank/non-session-first-line artifacts record no failure; same-size edit restoring mtime caught by ctime/samples; staged rows invisible until atomic commit; publication retry revalidates prefix; transaction rollback leaves pre-existing rows/checkpoint; reused message id stays in owning session; aborted/failed scans close descriptors; >batch pre-header messages restart without data loss; native string whitespace, >4096 exact custom type, and distinct long ids preserved.
- Telemetry/logging: existing `PI_TIMING` labels only; never log message/file content; warning/error strings unchanged.
- Startup: lazy load/unused session start performs no fs/db I/O; loader benchmark within existing +15% target.
