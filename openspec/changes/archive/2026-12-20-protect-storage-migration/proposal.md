## Why

An interrupted or failed storage migration can leave locks held, a partially published database or a failed Markdown synchronization behind, so later starts cannot finish the upgrade without manual cleanup and the user sees a success message for a sync that did not complete.

Tier: full. Capabilities: `storage-migration`, `memory-store`, `memory-commands`. Not breaking.

## What Changes

- Scope the legacy database migration lease and its cleanup through Effect, using one 5000 ms `Clock` deadline and releasing the lease on success, failure, abort, and shutdown.
- Classify every critical `sessions.db` failure and startup migration rejection with a stable `code` and `retryable` flag while keeping the existing fields, counter values and message prefixes.
- Record the staging, retirement and published-file identities of an in-flight database migration in the pending marker (JSON, versioned; old markers remain readable) and resolve interrupted retirements, partial publications and failed rollbacks on the next attempt under the lease.
- Move legacy files across filesystems through a temporary entry and no-overwrite publication, and write legacy project memory files through a temporary entry plus rename, so interrupted moves and merges leave no partial destination and retry cleanly.
- Isolate Markdown sync failures per file and scope, retry a failed read or reconciliation at most once, return typed retryable failures alongside existing counters and warnings, and have `/memory-sync-markdown` report partial failure without rolling back successful scopes.
- Record phase durations for migration and sync through the existing `PI_TIMING` lifecycle timing helpers.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. Behavior is added with `ADDED` requirements in `storage-migration`, `memory-store` and `memory-commands`.

## Impact

- **Code**: `src/extension-root-migration.ts`, `src/project-memory-migration.ts`, `src/handlers/sync-markdown-memories.ts`.
- **Tests**: `tests/extension-root-migration.test.ts`, `tests/project-memory-migration.test.ts`, `tests/handlers/sync-markdown-memories.test.ts` gain failure, interruption, retry, timing and no-op guardrail cases.
- **API**: additive `code`/`retryable` fields, an optional abort signal and clock seams on migration options, typed failures on project and sync results, and typed startup rejection. Existing exports, result fields, messages, counters, storage paths and file formats remain compatible.
- **Performance**: no extra directory scan or lease database on a file-only or absent legacy root; no extra retry or delay on a successful sync; disabled timing reads no clock. Pi loader median stays within +15% of the base commit on the same machine.
- **Dependencies**: none. Existing `effect` subpath imports only (`effect/Effect`, `effect/Clock`, `effect/Data`), no barrel imports.

## Out of scope

- Changing storage paths, the SQLite schema, Markdown or project-memory file formats, or deleting retained legacy project backups.
- Changing successful migration counters or existing success message text.
- Changing Markdown sync fingerprints, orphan pruning, FTS5 degraded behavior, or content scanning.
- Changing the shared lock coordinator, Markdown mutation lock, database recovery manager or extension startup ordering.
- New runtime dependencies, eager initialization behavior, or eager lazy-mode I/O.
