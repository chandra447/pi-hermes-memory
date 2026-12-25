Tier T2 full. Capabilities `memory-store` and `memory-commands`.

## Out of scope

Auto-restoring or re-importing snapshot entries, a delete or restore command, stable entry ids inside
memory files, changing the `§` format, scanning archives automatically, and any network or telemetry
surface.

## Why

A snapshot entry that is absent from the live file is indistinguishable from one the user deleted on
purpose: retention may spend its budget keeping reconciled history, and nobody can tell which losses
the tool acknowledged. Users also have no way to see what only survives in an artifact.

## What Changes

- Record acknowledged additions and deliberate removals in a per-store Markdown-adjacent ledger that
  holds only a hash of each entry identity, never the text. A successful mutation appends after its
  verified read; a failed or no-op mutation appends nothing.
- Retention stops treating a snapshot entry as unexplained when the ledger recorded its removal, so
  the absent-entry preference is spent on entries the tool acknowledged and never removed.
- Add `/memory-reconcile`, a read-only report that classifies every snapshot-only entry as removed,
  unaccounted, or unknown, accepts extra archive files or directories to search for a recoverable
  copy, and never re-imports an entry.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `memory-store` adds the entry ledger and makes retention ledger-aware.
- `memory-commands` adds `/memory-reconcile`.

## Impact

- **Code**: `src/store/memory-store.ts`, `src/store/entry-ledger.ts`, `src/store/memory-artifacts.ts`,
  `src/store/memory-reconcile.ts`, `src/handlers/reconcile-memory.ts`, `src/index.ts`,
  `src/constants.ts`.
- **Storage**: one new sidecar per store, `.memory-ledger.jsonl`, plus a single rotated generation
  `.memory-ledger.1.jsonl`. No migration; stores without a ledger report entries as unknown.
- **Tests**: ledger, reconciliation, retention classification, and command report tests in new files;
  the sidecar and known-limitation assertions in existing retention and publication tests change
  because the behavior they pinned is what this change replaces.
- **API**: additive command only. Tool names, parameters, config keys, and memory file formats are
  unchanged.
