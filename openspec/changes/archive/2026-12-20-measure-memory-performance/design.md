## Context

The storage layer spans SQLite Markdown mirrors, memory search, session JSONL ingestion and search, WAL close/checkpoint, corruption recovery, live indexing, and multiple Pi processes sharing `sessions.db`. The README documents lifecycle timing (`PI_TIMING=1`) and benchmarks for startup and jiti loading, but there is no repeatable way to measure storage latency, throughput, event-loop stalls or RSS. This change adds a development benchmark only.

## Goals / Non-Goals

- Report quick baseline metrics by default and larger opt-in metrics with the full profile, including live indexing elapsed time and event-loop maximum gap under a short external writer lock (#315).
- Enforce correctness outcomes on every run; report durations and event-loop delay without asserting noisy timing deltas. Gate wall-clock or memory performance only through an optional budget file.
- Keep runtime behavior untouched: no `src/` edits, new config, new env var, storage format, dependency, package script or startup I/O. Lazy startup stays I/O-free.
- Never emit stored memory or session content. Use only synthetic fixtures in a disposable temp directory; lifecycle timing continues through existing `PI_TIMING` labels.
- Reuse conventions from `scripts/benchmark-memory-startup.mjs` (disposable agent root, synthetic fixtures, JSON summary) and `scripts/benchmark-pi-loader.mjs` (fresh child processes, delimited JSON marker, error exit 2). Keep those two scripts unchanged and canonical for startup and loader measurements.

## Commands

Quick baseline (default, routine/CI mode):

```sh
node --import tsx scripts/benchmark-storage.mjs
```

Plan a profile without running fixtures:

```sh
node --import tsx scripts/benchmark-storage.mjs --profile full --plan
```

Larger opt-in profile (not run by default tests or CI):

```sh
node --import tsx scripts/benchmark-storage.mjs --profile full
```

Opt-in guardrail gate (quick or full):

```sh
node --import tsx scripts/benchmark-storage.mjs --profile quick --budget-file storage-budgets.json
```

The script runs from a development checkout with Node >=22.19 and the existing `tsx` dev dependency. It is not shipped in the package.

## Profile sizes

Every phase gets its own memory directory under one disposable root; databases and lock handles are closed between phases. Plan mode returns the same fixture/operation counts without creating the temp root.

| Phase | Quick default | Full opt-in |
|---|---|---|
| Memory write / read / search | 250 writes, 500 reads, 100 searches over 250 rows | 5000 writes, 10000 reads, 500 searches over 5000 rows |
| Session search | 50 searches over 8 files x 40 messages (320) | 300 searches over 80 files x 120 messages (9600) |
| Session ingestion | index 8 files, then index again to verify skip | index 80 files, then index again |
| Concurrent writers | 4 child processes x 50 writes (200) | 8 child processes x 250 writes (2000) |
| Contention event loop | 1 lock cycle, 120 ms hold, 5 ms probe interval | 5 cycles, 400 ms hold, 5 ms probe interval |
| Live indexing event-loop gap | 1 cycle, 120 ms external writer hold, default 50 ms live delay, 4 messages | 1 cycle, 250 ms external writer hold, default 50 ms live delay, 40 messages |
| Recovery rebuilt | 50 memories + 2 sessions x 30 messages, corrupt index page | 1000 memories + 20 sessions x 100 messages |
| Recovery recreated-empty | 1 non-SQLite `sessions.db` | 1 non-SQLite `sessions.db` |
| Shutdown | close after writes, WAL bytes before/after, reopen counts | same over full writes |
| RSS | sampled baseline, after each phase and peak | same |

Fixtures are deterministic from a fixed default seed and have unique content per row, each carrying a sentinel marker used by tests to prove content never reaches output. Session ingestion writes synthetic JSONL files matching the parser contract and calls the file-derived indexing path. Memory phases use the existing Markdown-mirror memory store functions (`addMemory`, `getMemories`, `searchMemories`); session phases use `indexSessionFromFile`, `searchSessions`, `getIndexedMessageCount`, `scheduleLiveSessionIndex`, `waitForLiveSessionIndex` and the real `indexLiveSession`.

Recovery fixtures copy the existing corrupt-recoverable-index-page approach from `tests/store/db.test.ts`: populate a database, close it, flip bytes of the `idx_messages_timestamp` page, then reopen and wait for the startup integrity scan, recording strategy, duration and recovered row counts. The unrecoverable fixture writes non-SQLite bytes and expects `recreated-empty`.

Contention uses a child process that opens the same `sessions.db`, acquires `BEGIN IMMEDIATE`, prints a ready marker, holds for the configured duration, then commits. The parent waits for ready, first samples an idle event-loop delay baseline, then records `node:perf_hooks.monitorEventLoopDelay({ resolution: 1 })` around a real write that waits on the existing 5000 ms busy timeout. It asserts only that the write succeeded; delay percentiles are reported, not thresholded. No runtime busy-timeout change is introduced.

Live indexing uses the default scheduled live-index path with no injected indexer or wrapper under a short external writer hold. The child holds `BEGIN IMMEDIATE` briefly and signals ready; the parent starts a 10 ms heartbeat, schedules `scheduleLiveSessionIndex` with a synthetic session snapshot and default delay, awaits `waitForLiveSessionIndex`, and waits one final heartbeat tick before clearing it. It asserts the expected messages were stored and no error was reported, and reports elapsed duration and maximum heartbeat gap separately. The heartbeat spans scheduling through completion so contention in the production live-index path is measured (#315).

## Output contract

One JSON object on stdout:

```json
{
  "ok": true,
  "schemaVersion": 1,
  "profile": "quick",
  "plan": false,
  "seed": 1,
  "runtime": { "node": "v22.x", "platform": "darwin", "arch": "arm64" },
  "fixture": { "memories": 250, "memoryWrites": 250, "memoryReads": 500, "memorySearches": 100, "sessions": 8, "messages": 320, "sessionSearches": 50, "writers": 4, "writerWrites": 200, "liveMessages": 4, "recoveryMemories": 50, "recoveryMessages": 60 },
  "metrics": {
    "write": { "ops": 250, "totalMs": 0, "opsPerSec": 0, "p50Ms": 0, "p95Ms": 0, "p99Ms": 0 },
    "read": { "ops": 500, "totalMs": 0, "opsPerSec": 0, "p50Ms": 0, "p95Ms": 0, "p99Ms": 0 },
    "memorySearch": { "ops": 100, "totalMs": 0, "opsPerSec": 0, "p50Ms": 0, "p95Ms": 0, "p99Ms": 0 },
    "sessionSearch": { "ops": 50, "totalMs": 0, "opsPerSec": 0, "p50Ms": 0, "p95Ms": 0, "p99Ms": 0 },
    "sessionIngestion": { "files": 8, "messages": 320, "totalMs": 0, "messagesPerSec": 0, "secondPassSkipped": 8 },
    "concurrentWriters": { "processes": 4, "writes": 200, "totalMs": 0, "writesPerSec": 0, "busyErrors": 0 },
    "shutdown": { "closeMs": 0, "walBytesBefore": 0, "walBytesAfter": 0, "reopenMessages": 0, "reopenMemories": 0 },
    "liveIndexing": { "messages": 4, "holdMs": 120, "delayMs": 50, "elapsedMs": 0, "maxGapMs": 0, "heartbeatIntervalMs": 10, "heartbeatTicks": 0, "errors": 0 },
    "recovery": {
      "rebuilt": { "strategy": "rebuilt", "totalMs": 0, "recoveredRows": {}, "backupCount": 1 },
      "recreatedEmpty": { "strategy": "recreated-empty", "totalMs": 0, "backupCount": 1 }
    },
    "eventLoopDelay": { "cycles": 1, "holdMs": 120, "writeWaitMs": 0, "probes": 0, "baselineMaxMs": 0, "p50Ms": 0, "p95Ms": 0, "p99Ms": 0, "maxMs": 0 },
    "rss": { "baselineBytes": 0, "peakBytes": 0, "deltaBytes": 0 }
  },
  "checks": [ { "name": "write.count", "ok": true } ],
  "failures": []
}
```

Plan mode returns the same envelope with `plan: true`, the selected profile and planned fixture counts, `metrics: {}`, no checks/failures, and no temp directory.

- Output contains metric names, counters, durations, byte sizes and check names only. Content sentinel markers used by fixtures must never appear on stdout or stderr. SQL error messages are reduced to error names/codes, never bound parameters.
- `checks` names include write/read/search counts, search hits, session ingestion counts and second-pass skip, concurrent writer total and zero busy failures, shutdown WAL truncation and reopened counts, live indexing message count, zero errors, a tick and finite elapsed/max-gap values, both recovery strategies and recovered rows, contended write success, and finite RSS/latency/event-loop values. No check compares one duration against another.
- Exit `0` only when every check is ok, every budget passes, and cleanup succeeds. Any usage, setup, check, budget or cleanup failure exits `2` and still prints one JSON object with `ok: false` and a `failures` entry: `{ "kind": "usage" | "setup" | "check" | "budget" | "cleanup", "message": ... }`, plus `metric`, `observed`, `budget` for budget failures.
- Budgets: an optional JSON file maps dot paths under `metrics` (for example `write.p95Ms`, `eventLoopDelay.maxMs`, `rss.peakBytes`) to non-negative finite maxima. Malformed JSON, non-numeric or negative values fail before fixture creation. Unknown metric paths fail as budget failures naming the path. A breach reports metric, budget and observed. No default wall-clock thresholds: machines and filesystems differ; the README (maintainer-owned) documents measuring a same-machine baseline and passing budgets in CI.

## Resource lifecycle

- Temp root is created with `mkdtemp` under the OS temp directory (`TMPDIR` respected); `PI_CODING_AGENT_DIR` points inside it before storage modules are dynamically imported. The real agent root is never touched. Plan mode creates no temp root.
- All open `DatabaseManager` instances are tracked and closed in `finally`. `AtomicLockCoordinator.closeHandles()` runs before removal so recovery lock files do not hold the directory open on Windows.
- Child processes (writers, lock holder) are tracked with a timeout; on timeout or any error the parent kills remaining children and waits for them before cleanup. Child stderr is inherited so existing `PI_TIMING=1` spans remain visible and unmodified.
- Cleanup runs on success, thrown failure and SIGINT/SIGTERM. Signal handlers kill children, close databases and lock handles, remove the temp root, then exit 130/143. Temp removal retries a few times; a cleanup failure is reported as a failure and exits 2 rather than silently leaving artifacts.
- `monitorEventLoopDelay` histograms are disabled in cleanup. No output file, server, timer or process outlives the run.

## Failure tests

`tests/benchmark-storage.test.ts` spawns the script with an isolated `TMPDIR` and verifies the spec scenarios using quick mode only plus full profile plan mode:

- quick default returns exit 0, one JSON object, all metric groups and checks, removes the temp root, leaves a pre-existing sentinel agent root untouched, and omits fixture sentinels from stdout/stderr;
- full profile plan reports larger planned fixture and operation counts than quick and creates no temp directory;
- invalid profile/option, malformed/negative budget and unknown-path budget exit 2 with JSON failures and no temp artifacts;
- a budget of zero for a nonzero metric exits 2 with metric, budget and observed values;
- recovery reports `rebuilt` with expected row counts and `recreated-empty` with quarantined backup; shutdown reports WAL size zero and reopened counts; concurrent writers report zero busy failures; session second pass reports skipped files; contention reports finite event-loop delay percentiles and a successful write without asserting a delta; live indexing reports expected messages, zero errors, elapsed duration and max heartbeat gap separately under a short external writer hold; RSS baseline/peak/delta are finite non-negative bytes;
- with `PI_TIMING=1`, existing stderr timing lines for `database.open` and `database.checkpoint` appear, no fixture content appears, and stdout stays one JSON object.

## Decisions

- Keep one compact standalone script using dynamic imports of existing storage modules instead of registering the extension or copying store logic. This measures the real code path and preserves lazy startup.
- Give each phase its own database to keep outcomes exact and avoid cross-phase interference; accept slightly more open/close cost as it is not part of per-op timings.
- Use real child processes for concurrent writers and lock contention because SQLite WAL waits happen across connections/processes and synchronous `node:sqlite` calls block the parent event loop; in-process fake writers would not exercise busy handling.
- Correctness checks assert outcomes only; wall-clock comparisons are noisy across machines, so durations and percentiles are reported and thresholds are opt-in via budget file.
- Read/write/search operations call the exported store APIs directly (no model/extension lifecycle), keeping the benchmark focused on storage.
- Use the default live scheduler with no injected `indexLiveSessionFn`; measure its event-loop impact with a short heartbeat, include one final tick before clearing, and report elapsed time and maximum gap under separate names.

## Risks / Trade-offs

- Timing varies with filesystem cache, CPU and disk. Quick run is a baseline; compare same-machine runs and multiple repetitions before drawing conclusions. Full profile is intentionally opt-in because it writes thousands of FTS rows and runs ~seconds to tens of seconds.
- Event-loop delay and live-index busy measurements depend on the child holding the write lock before the parent acts; explicit ready markers make ordering deterministic. If the child fails to lock, the write/indexing checks fail rather than reporting misleading outcomes.
- Windows temp deletion can race open handles; closing databases and shared lock handles before retrying removal addresses it, and a cleanup failure is reported instead of hidden.
- A crash or SIGKILL can leave a temp directory under `TMPDIR`; the prefix is disposable and no user data or agent state is touched.
- Node-only developer script (uses `node:perf_hooks` and the existing SQLite driver) while extension runtime remains Node/Bun compatible.

## Migration

No data or API migration. Reverting deletes `scripts/benchmark-storage.mjs` and its test.
