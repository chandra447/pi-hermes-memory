## Why

Live session indexing currently blocks Pi's UI thread for up to the 5 s SQLite busy timeout, re-reads and re-parses the entire session JSONL on every `message_end`, and permanently skips a real session whose first line was damaged; large JSONL files also make that freeze and CPU cost grow with total history size.

Tier: full. Capabilities touched: `session-indexing` (ADDED requirements). Related code: `src/store/db.ts` (`memory-store`) receives two scoped helpers supplied by Main; no `memory-store` behavior or requirement changes. Not BREAKING.

## What Changes

- Add a bounded streaming JSONL reader using the maintained `stream-json` parser (as in PR #228), loaded on first use so module import and lazy startup stay I/O-free. It reads 64 KiB chunks, keeps ignored media/tool payloads bounded, decodes split UTF-8, and preserves existing parsing, custom-message projection, truncation, and malformed-line behavior.
- Store per-file indexing progress at complete-record boundaries after committed batch writes, keyed to file identity, size, mtime/ctime, projection key, header, and bounded prefix samples. Normal appends read only the new tail; config-projection changes, mutation, truncation, replacement, or mismatch invalidates the checkpoint and rebuilds. Same-size edits with restored mtime are caught by ctime and samples.
- Replace whole-file indexing with batched writes (at most 64 messages or 512 KiB extracted text) and asynchronous scans that yield to the event loop. Existing synchronous entry points remain exported and behave equivalently.
- Classify JSONL candidates three ways (session, non-session artifact, damaged). Blank/empty and non-session-first-line files stay artifacts. Damaged candidates go through the parser; only a clean parse ending with no session records a failure, and unchanged recorded failures neither demand a backfill every startup nor consume incremental slots. Busy/closed/abort/I/O errors never record failures or discard existing rows.
- Bound each session-indexing database write wait to at most 25 ms with a scoped busy timeout that restores the 5000 ms default. Async paths retry busy/locked errors on a bounded deferred Effect schedule; busy and closed errors never trigger corruption recovery or discard rows; exhausted retries keep the existing warning text.
- Use the supplied `DatabaseManager.withBusyTimeout` and `isDatabaseBusyError` db API, reacquire `getDb()` per batch, and update live, backfill, manual command and shutdown wiring to use the async path while preserving timer seams, coalescing, lazy startup and shutdown waits.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. New behavior is added as `ADDED Requirements` under `session-indexing`.

## Impact

- **Code**: `src/store/session-parser.ts`, `src/store/session-indexer.ts`, new `src/store/session-stream.ts`, `src/store/session-checkpoint.ts` and `src/store/session-index-retry.ts`, `src/handlers/session-live-index.ts`, `src/handlers/session-backfill.ts`, `src/handlers/index-sessions.ts`; `src/index.ts` shutdown wiring, `src/store/db.ts` helpers, `src/store/db-integrity-worker.mjs` mapping and `openspec/code-map.yaml` owned by Main/Integrity.
- **Tests**: new parser/classification, stream, checkpoint, indexer busy/async and command tests; added cases in the existing session indexer/live-index/backfill/lazy-startup suites without editing existing assertions. Includes bounded-heap, blank/artifact, config-change, partial-row, same-size-edit and event-loop responsiveness guardrails.
- **Storage**: no schema change. Uses existing `extension_metadata` for checkpoints and damaged-file failure records; existing `session_files` semantics unchanged. Existing database rows remain valid; first upgrade pass may rebuild one checkpoint.
- **Dependencies**: `stream-json` added (pinned, per PR #228), loaded only on first session parse; no other runtime dependency, worker thread or child process.
- **Startup**: no new module-load I/O or timers; lazy startup stays I/O-free. Existing PI_TIMING phase labels stay and log no content.
- **Attribution**: adapts streaming/checkpoint ideas and `stream-json` usage from `contrib228` (JY Zhao), preserving attribution; see `design.md`.

## Out of scope

- Moving SQLite to a worker thread or making the storage drivers asynchronous.
- Changing retention, exclusions, custom message type configuration, tool/config/public message text, file paths, or the `§` memory format.
- Full-prefix cryptographic verification on every append; ctime plus bounded samples cover same-size edits, with the sampled caveat documented in `design.md`.
- Rewriting unrelated indexing callers or changing how markdown memories are stored or synced.
