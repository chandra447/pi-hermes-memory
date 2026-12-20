Every task is verified by the listed command from a development checkout with Node >= 22.19. Existing test assertions are not edited. The first task writes the failing tests; later tasks make them pass. Maintainers own README, CI, code-map and changelog changes.

## 1. Failing tests

- [x] 1.1 Add `tests/benchmark-storage.test.ts` covering every scenario in `specs/extension-lifecycle/spec.md`: quick default isolation and metrics, full-profile plan sizes, invalid options, sentinel content absence, `PI_TIMING=1` label-only output, write/read/search counts, concurrent writers, idempotent session ingestion, shutdown WAL/reopen, both recovery strategies, contention outcome/delay reporting, live indexing elapsed and event-loop max gap, RSS samples, budget breach, unknown budget metric and passing run. Use quick mode only; full profile is exercised via plan mode. Verify: `npx tsx --test tests/benchmark-storage.test.ts` (fails because `scripts/benchmark-storage.mjs` does not exist).

## 2. Script foundation

- [x] 2.1 Add `scripts/benchmark-storage.mjs` CLI with default quick profile, `--profile full`, `--plan`, unknown-option rejection, dynamic storage imports after setting a disposable temp agent root, JSON envelope, exit codes 0/2, and cleanup in success/failure/signal paths (close databases, `AtomicLockCoordinator.closeHandles()`, remove temp root with retries, report cleanup failure). Verify: `npx tsx --test --test-name-pattern "quick profile|full profile|invalid options|cleanup" tests/benchmark-storage.test.ts`.
- [x] 2.2 Define quick and full fixture plans from the design table, deterministic synthetic content with sentinel markers, per-phase memory directories, and runtime/fixture metadata in output. Verify: `npx tsx --test --test-name-pattern "full profile|Quick profile reports" tests/benchmark-storage.test.ts`.

## 3. Storage operations

- [x] 3.1 Measure memory write (`addMemory`), read (`getMemories`) and search (`searchMemories`) with per-op latency percentiles, throughput, expected count/hit checks, and RSS baseline/peak/delta sampling. Verify: `npx tsx --test --test-name-pattern "write, read, and search|RSS" tests/benchmark-storage.test.ts`.
- [x] 3.2 Generate synthetic session JSONL files, measure file-derived ingestion (`indexSessionFromFile`), second-pass skip, session search (`searchSessions`) with expected message/search counts, and report metrics without content. Verify: `npx tsx --test --test-name-pattern "Session ingestion|Quick profile reports" tests/benchmark-storage.test.ts`.

## 4. Concurrency and lifecycle

- [x] 4.1 Add a child-process writer mode reusing the loader benchmark's delimited JSON marker, spawn quick/full writer counts against one database with a synchronized start, aggregate writes/timing/busy errors, and assert expected total with zero busy failures. Verify: `npx tsx --test --test-name-pattern "Concurrent writers" tests/benchmark-storage.test.ts`.
- [x] 4.2 Measure storage shutdown: leave uncheckpointed WAL writes, record WAL bytes before/after `close()`, close duration and reopened row counts; assert WAL truncated to zero and counts intact. Verify: `npx tsx --test --test-name-pattern "Shutdown" tests/benchmark-storage.test.ts`.
- [x] 4.3 Add recovery fixtures using the existing corrupt recoverable index-page technique and a non-SQLite file: record strategy, duration, recovered row counts and quarantined backups for rebuilt and recreated-empty. Verify: `npx tsx --test --test-name-pattern "Recovery|Content|Stored content" tests/benchmark-storage.test.ts`.
- [x] 4.4 Add contention mode: sample idle event-loop delay baseline, child holds `BEGIN IMMEDIATE` briefly, parent waits for ready, measures the contended write and event-loop delay percentiles, and asserts the write succeeded and values are finite non-negative; no timing delta assertion. Verify: `npx tsx --test --test-name-pattern "Contention|Stored content" tests/benchmark-storage.test.ts`.
- [x] 4.5 Add live indexing event-loop gap mode: short external writer hold child, default `scheduleLiveSessionIndex`/`waitForLiveSessionIndex` over a synthetic snapshot with no injected indexer, 10 ms heartbeat across scheduling through completion including the final tick before clearing, assert expected messages and zero errors, and report hold, delay, elapsed and max gap separately. Verify: `npx tsx --test --test-name-pattern "Live indexing|Stored content" tests/benchmark-storage.test.ts`.

## 5. Guardrails

- [x] 5.1 Implement `--budget-file` validation (non-negative finite numbers, malformed/negative rejected before fixtures), dot-path lookup under metrics, breach/unknown-path failures naming metric/budget/observed, and JSON failure output; verify passing/failing exits and content-safety scenarios including `PI_TIMING=1`. Verify: `npx tsx --test --test-name-pattern "budget|Budget|timing diagnostics|Passing run" tests/benchmark-storage.test.ts`.

## 6. Verification gates

- [x] 6.1 Run `npm run check` and `node scripts/check-openspec.mjs`.
- [x] 6.2 Run `npx tsx --test tests/benchmark-storage.test.ts` and `npx tsx --test tests/lazy-startup.test.ts` (lazy startup unchanged).
- [x] 6.3 Run the quick profile and capture baseline JSON outside the repo: `node --import tsx scripts/benchmark-storage.mjs > /tmp/pi-reliable-baseline.json`; confirm exit 0, one JSON object, no leftover temp directories. Verify full plan only: `node --import tsx scripts/benchmark-storage.mjs --profile full --plan`.
