## Context

Retention already compares artifact entries with the live file by identity, but it has no record of
what the tool deliberately removed, so it treats a reconciled removal like a possible loss. The
SQLite mirror cannot serve as that record: it is derived from Markdown and drops rows that leave the
file, which is exactly the case being diagnosed.

## Goals / Non-Goals

- Goal: every entry the tool acknowledged is recoverable and any loss is visible.
- Goal: a report a user can run without changing state.
- Non-goal: deciding for the user whether a missing entry should come back.

## Decisions

- **Per-store JSONL ledger next to the memory files.** Follows the `.overflow-episodes.json`
  precedent, keeps global and project stores independent, needs no schema migration, and is visible
  to other sessions that point at the same directory.
- **Keyed records.** A record holds `v`, `at`, `op` (`ack` or `remove`), `target`, and an HMAC-SHA-256
  of the entry identity (target plus decoded text plus project scope) under a random 32-byte key in
  `.memory-ledger.key`, owner-only. A plain hash of a short entry ("use pnpm") falls to a word list, so
  the key is what makes the ledger content-free in practice; the key lives with the store it describes.
- **Append after the verified read, inside the mutation lock.** The diff is computed from the planned
  before/after sets, so the record attributes what the tool did, not what an external editor did.
  Append failures are swallowed and the acknowledged write stands; the entry degrades to unknown.
- **Bounded by rotation.** At 2 MiB the current generation becomes `.memory-ledger.1.jsonl` and the
  older one is dropped. Dropped history degrades classification to unknown, never to a false loss. A
  rename blocked by a held-open handle is retried once; if it still fails the append is skipped, so the
  file cannot grow past the bound.
- **Last record wins per identity.** A re-add after a removal makes the identity acknowledged again.
- **Classification, not restoration.** Snapshot-only entries are `removed` (recorded removal),
  `unaccounted` (acknowledged, never removed), or `unknown` (no record). The report lists
  unaccounted entries and prints explicit counts; it never writes to a memory file.
- **Archives are caller-supplied.** `/memory-reconcile <path>...` searches those files or directories
  for a copy so the report can say an entry is still recoverable elsewhere. Nothing is scanned by
  default.

## Risks / Trade-offs

- The ledger view is re-read when the file's size or mtime changed, so a removal recorded here cannot
  outlive a re-add recorded by another session.
- Two writers appending to the same ledger at once can interleave on rotation. Losing a generation
  only weakens classification to unknown, and every append is a single small write.
- Write-time pruning runs before the current mutation's append, and a crash between publish and
  append leaves the removal unrecorded. Both read as unaccounted, which keeps the artifact and
  reports it rather than dropping it.
- The ledger is a new file on the write path. It is written only when an entry is added or removed,
  never for a no-op, and it is read only when a retention decision or the report needs it.

## Migration Plan

No migration. Existing stores have no ledger; their snapshot entries report as unknown and retention
keeps its current behavior until the first recorded removal. Rollback is deleting the sidecar and the
command registration.
