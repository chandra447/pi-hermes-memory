## Why

On Node 22 the startup integrity scan worker prints `ExperimentalWarning: SQLite is an experimental feature and might change at any time` to the terminal on every Pi start: the worker thread owns its own process object, so the main-thread suppressions (Pi's warning emitter override and the SQLite driver's load-time filter) do not cover the worker's `node:sqlite` load.

Tier: mini. Capabilities: `memory-store`. Not breaking: the scan result, driver choice, and every other warning are unchanged; only that one warning stops reaching stderr.

## What Changes

- Suppress exactly the SQLite `ExperimentalWarning` while the startup scan worker loads its SQLite driver, mirroring the main-thread driver's existing suppression; every other warning passes through and the warning emitter is restored afterwards.
- Add a unit test for the suppression (string, options-object, and Error-shaped warnings; other warning types pass through; emitter restored) and a child-process test asserting the worker's stderr stays clean for a healthy database.
- Add a CHANGELOG `[Unreleased]` Fixed entry.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `memory-store`: one ADDED requirement — the startup scan worker's SQLite driver load does not leak the experimental warning to stderr, while other warnings pass through unchanged.

## Out of scope

- The main-thread driver's existing load-time suppression — unchanged.
- Blanket suppression (for example `--no-warnings`) for the worker — only the SQLite experimental warning is dropped.
- The Bun driver branch — it prints no such warning.

## Impact

- **Code**: `src/store/db-integrity-worker.mjs`.
- **Tests**: `tests/store/db-integrity-worker.test.ts`; existing assertions stay unchanged.
- **Docs**: `CHANGELOG.md` `[Unreleased]`.
- **API**: none — internal worker file; no tool, command, config key, or storage format change.