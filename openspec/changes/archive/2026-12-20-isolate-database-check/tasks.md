Every task is verified by the listed command; existing test files and assertions are not edited. The first task adds new failing tests before implementation. The Main agent owns `openspec/code-map.yaml`, README, CI, and changelog.

## 1. Failing tests

- [x] 1.1 Add new isolated `tests/store/db-integrity-worker.test.ts` covering event-loop ordering during a pending startup scan, worker-detected corruption recovery, disabled scan worker absence, bounded busy deferral without recovery or synchronous fallback, exhausted deferral, worker launch failure fallback without losing recovery, generation cancellation on close/reopen, stale result discard, close/wait settlement, child process exit with a pending scan, lazy import/worker absence, `PI_TIMING` single label, content exclusion, read-only WAL without SHM, and both busy APIs. Verify: `npx tsx --test tests/store/db-integrity-worker.test.ts` (new tests fail before implementation).

## 2. Worker

- [x] 2.1 Add `src/store/db-integrity-worker.mjs` as plain ESM: validate invocation, choose `node:sqlite` or `bun:sqlite` at runtime, open read-only with zero busy timeout, run `PRAGMA quick_check`, close before posting, send only status plus failure messages, and keep no content or timing output. Verify: `node --check src/store/db-integrity-worker.mjs`.

## 3. Database manager integration

- [x] 3.1 Integrate lazy worker launch without static worker imports, generation fencing, synchronous scan detach on close with immediate reopen, no checkpoint against a terminating worker, close/recovery termination and pending-wait settlement, stale-result discard, single-attempt fallback to the deferred main-thread scan, confirmed-corruption gating in fallback and health probe, bounded busy deferral using the shared classifier (no recovery or synchronous fallback on contention), `quickCheckOnOpen` sampling, existing `database.quick-check` timing, and unchanged public `DatabaseManager` signatures. Verify: `npm run check && npx tsx --test tests/store/db-integrity-worker.test.ts tests/store/db.test.ts tests/store/sqlite-lazy-load.test.ts`.
- [x] 3.2 Add exported `isDatabaseBusyError` and `DatabaseManager.withBusyTimeout` with primary/extended code and message classification, corruption/closed exclusions, scoped restore, and closed/replaced-handle skip; reuse the classifier for startup scans and FTS migration busy retries. Verify: `npx tsx --test tests/store/db-integrity-worker.test.ts`.

## 4. Runtime and performance gates

- [x] 4.1 Run the affected suite under Node and Bun and record Bun worker/read-only WAL behavior. Verify: `npx tsx --test tests/store/db-integrity-worker.test.ts && bun test tests/store/db-integrity-worker.test.ts`.
- [x] 4.2 Verify Pi loader import budget and lazy startup unchanged. Verify: `node scripts/benchmark-pi-loader.mjs . 5 && npx tsx --test tests/lazy-startup.test.ts`, with the median import time within +15% of the branch base.

## 5. OpenSpec validation

- [x] 5.1 Validate the change strictly and check new literals against `src/`. Verified: `npx --yes @fission-ai/openspec@2.4.1 validate isolate-database-check --strict --no-interactive` passes and new spec literals occur in `src/`. `node scripts/check-openspec.mjs --no-openspec` reports only `src/store/db-integrity-worker.mjs` unmapped; the Main agent owns adding that mapping to `openspec/code-map.yaml`.
