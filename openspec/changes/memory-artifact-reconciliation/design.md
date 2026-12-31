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
- **Compute the diff after the verified read under the mutation lock; append after releasing the lock.**
  The diff is computed from the planned before/after sets, so the record attributes what the tool did,
  not what an external editor did. Append failures never fail the landed mutation; they mark the
  affected identities in `.memory-ledger.stale` and return a warning.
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

## Review-round amendments (2026-12-24)

- **`evict` is a third op, not a version bump.** Capacity eviction and consolidation drops are tool-initiated, so recording them as `remove` would treat a size policy as a decision and let retention prune the last copy of an evicted entry. `evict` keeps the absent-entry preference and gets its own informational total in the report; the record stays `v: 1`, so a reader that predates the op skips one line instead of every line.
- **A skipped append is a lost revoke.** "A ledger failure never changes the tool result" holds, but "a failed append degrades to unknown" holds only for identities with no prior `remove`. A re-add whose `ack` is skipped leaves the older `remove` in force, so a failed append now writes `.memory-ledger.stale` naming those identities; readers stop trusting their removal until a later append for the identity lands.
  - Residual, stated rather than implied: if the marker write also fails (the same directory just refused the append), nothing durable says the ledger is behind and the store stays best-effort exactly as before.
  - A marker that never clears is a permanent partial disable, so it is surfaced as a mutation warning and as a `/memory-reconcile` warning with its scope.
- **Ordering is the ledger's own clock, not the wall clock.** New records are stamped `max(Date.now(), highest_at_in_ledger + 1)` from a forced read, so a backwards clock step and a same-millisecond tie cannot invert an append order.
- **The target is passed down, not derived.** `resolveStoragePath` canonicalises, so a symlinked `USER.md` reached retention with the target file's basename and fell through to `memory`; a memory-side removal of the same text could then suppress retention for the user file. Callers know the logical target, so they pass it to `pruneRecoveryFiles` and `artifactHasAbsentEntry`.
- **Ledger reads are stamped.** A rotation between the rotated and current reads can skip a whole generation, leaving an older removal over a newer acknowledgement, so both generations' identity is compared before and after the read and the read is retried once; a still-moving read keeps nothing, which classifies as unknown.

- **Marker write and clear are crash-safe.** The marker is written temp-then-rename, because a plain write truncated by a crash produced an unparsable marker, and the old clear path then deleted it, which silently re-trusted every removal it had been suppressing. A marker that reads as global or unparsable is now never cleared by a later append: an unknown scope is not an empty scope.
- **Every append failure warns.** A plain append failure (EACCES, ENOSPC, EISDIR) carries no key or rotation error of its own, so it is wrapped in `MemoryLedgerAppendError` and mapped to a mutation warning; the marker is its durable signal and the warning is the immediate one.
- **Residual on ordering:** the `at` clamp is monotonic per writer, not globally. Two flushes that read the same highest `at` in the same millisecond tie, and the tie falls back to file order. Serialising the append under the store's mutation lock makes the order global; that is a separate change and is not claimed here.
