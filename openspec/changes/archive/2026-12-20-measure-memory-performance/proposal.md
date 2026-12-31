## Why

Contributors and maintainers cannot tell whether a storage, search, indexing, shutdown or recovery change improves or regresses latency, event-loop responsiveness or memory use. Add a repeatable developer benchmark for the SQLite-backed memory and session stores.

Tier: full. Capability: `extension-lifecycle`. Not breaking.

## What Changes

- Add `scripts/benchmark-storage.mjs`, run from a development checkout with `node --import tsx`, with a default quick profile for routine and CI use and an opt-in full profile with larger fixtures.
- Measure memory read, write and search, session search, concurrent writers, session ingestion, storage shutdown, recoverable and unrecoverable corruption recovery, event-loop delay under SQLite contention, live indexing elapsed time and event-loop maximum gap under a short external writer hold, and RSS.
- Verify correctness outcomes on every run (counts, search hits, writes, ingestion, WAL, recovery, live indexing) and report durations without asserting noisy timing deltas. Accept an optional JSON budget file for explicit performance guardrails.
- Reuse the temp-root isolation, child-process JSON marker and output conventions of the existing startup and loader benchmarks; keep those benchmarks as the canonical startup and loader measurements.
- Add `tests/benchmark-storage.test.ts`. README, CI, code-map and changelog updates stay with their maintainers.
- Keep all runtime behavior unchanged: no runtime dependency, config key, storage format, tool, command, package script or startup I/O. Existing `PI_TIMING` logs remain unchanged and no stored content is emitted.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. The storage benchmark contract is added as a new `extension-lifecycle` requirement under `ADDED Requirements`.

## Impact

- **Code**: `scripts/benchmark-storage.mjs` (new), `tests/benchmark-storage.test.ts` (new). No `src/` or `package.json` change.
- **Runtime**: none. Lazy startup stays I/O-free; existing `PI_TIMING` labels and format are untouched.
- **Data**: synthetic fixtures only, created under a disposable OS temp directory and removed before exit; output carries counts, timings and sizes only.
- **CI**: not changed by this proposal. CI runs the quick profile only; full is opt-in and not part of default tests.
- **Dependencies**: none added; development use relies on the existing `tsx` dev dependency.

## Out of scope

- CI workflow, README, code-map and changelog edits (maintainers own these).
- Committed default wall-clock thresholds; machines differ, and noisy performance deltas are reported rather than asserted.
- Changing storage, search, indexing, recovery or shutdown behavior, or fixing bottlenecks found by the benchmark.
- Benchmarking Pi startup, jiti loading, TUI rendering or model completions (covered by existing benchmarks).
