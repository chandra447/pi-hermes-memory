## Why

A successful memory write can be acknowledged even though an external edit overwrote or replaced the published result, leaving users with `success: true` while a durable entry is missing. Recovery snapshots that still hold entries absent from the live file are also pruned without distinction from reconciled history.

Tier: full. Capability: `memory-store`. Not breaking.

## What Changes

- Verify a post-publish disk read once and use that same read for the receipt, the SQLite mutation observer, and the commit decision; tolerate unrelated external edits by entry identity, reject a vanished planned change, and reject a verified state over an enforced limit without another publish. Duplicate no-op acknowledgements verify the fingerprint used for planning through that same final read and retry when the file changed.
- Isolate each mutation attempt to its own disk snapshot, re-derive the operation from fresh disk truth on conflict, and keep the existing two-retry bound while stopping on cancellation or a planned mutation invalidated by an external edit; cancellation after a conflict reconciles stored entries and observer to final disk state with no optimistic residue.
- Reject content containing the `\n§\n` entry delimiter before publishing for add, replace, batch-plan add/replace, and failure-memory builds, so one logical entry never persists as two.
- Define entry identity from decoded text plus optional `project64` scope, ignoring `created`/`last` date metadata and metadata-comment formatting; use it for receipt survival and artifact comparison, never raw bytes or artifact filename timestamps.
- Without adding a permanent journal, preserve recovery, retired, and conflict artifacts that contain entries absent from the live file conservatively **inside** the existing age, count, and byte limits: prefer absent-entry artifacts over present-only artifacts when limits force a choice, never restore entries into the live file, keep hard age caps, and report retained/dropped absent-entry artifact counts.
- Document that deliberate tool removals and unexplained losses are indistinguishable without tombstone/journal state; counts include both.
- Add additive typed `error_code` values to mutation failures (`write_conflict`, `cap_exceeded`, `cancelled`) and typed maintenance failure records plus absent-entry counters, preserving all existing messages, fields, tool APIs, commands, and Markdown/SQLite formats. Maintenance pruning failures such as unreadable directories or failed artifact inspection/removal propagate as `prune_failed` instead of counting a store as maintained.
- Adapt contributor receipt/attempt-isolation work from PR #330 (`joshua-zyy`) with attribution in the implementation; add isolated regression tests in new files with temp `projectsMemoryDir` paths, and update the one existing delimiter known-limitation assertion to the new rejected contract.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `memory-store`: delimiter-containing content is rejected instead of splitting on write, replacing the existing known-limitation scenario; new behavior is otherwise added as ADDED requirements.

## Impact

- **Code**: `src/store/memory-store.ts`, `src/store/recovery-maintenance.ts`, and optional additive `MemoryResult.error_code` type in `src/types.ts` (authorized by Main).
- **Tests**: new isolated files `tests/store/memory-publication.test.ts`, `tests/store/recovery-orphans.test.ts`, and `tests/store/memory-publication-guards.test.ts` set temp `projectsMemoryDir` and `memoryDir` paths; only the existing delimiter known-limitation assertion is updated, other existing tests untouched.
- **Storage**: no new sidecar, journal, schema, or migration. Existing `.recovery-*`, `.retired-*`, and `.conflict-*` retention rules and caps stay in force.
- **API**: additive optional `error_code` on failed `MemoryResult` values and additive counters/`failures` on `RecoveryMaintenanceResult`; existing messages, fields, tool parameters, commands, config keys, and file formats unchanged.
- **Runtime**: no new runtime dependency; no extra writes on successful mutations; lazy startup remains I/O-free; content-free timing uses existing `PI_TIMING`.
- **Ownership**: Main owns `openspec/code-map.yaml`, CI, `CHANGELOG.md`, and `README.md`.

## Out of scope

- Adding a permanent acknowledgment journal, tombstones, stable entry IDs, a user-facing reconcile/delete command, or auto-restoring missing entries.
- Distinguishing deliberate removals from unexplained loss, or recovering entries lost before retention sees them.
- Changing Markdown/SQLite formats, storage paths, tool result text quoted by existing specs, lock protocols, or retention guarantees.
