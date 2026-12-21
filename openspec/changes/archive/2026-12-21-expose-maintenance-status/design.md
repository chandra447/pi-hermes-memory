# Design

## Context

Indexing and consolidation have separate lifetimes. Console notes cannot tell a user whether local work will resume.

## Goals / Non-Goals

Expose local automatic work without creating a new scheduler, persistent preferences or a remote control plane.

## Decisions

1. Subscribe to the two owners through a session-scoped snapshot of phase, safe counters, coverage and reason enums. No raw exceptions or user content. Use one namespaced status slot, coalesce updates and fall back to command notifications.
2. Register /memory-maintenance outside the initialization guard. Cold pause sets an in-memory gate; cold resume only clears it. After initialization, pause cancels pending waits and proposal work, allows an atomic publication to finish and blocks the next automatic batch. Explicit imports can take over without reviving automatic scheduling. Resume asks the existing owners to recheck eligibility, never resets retry counters.
3. On replacement, shutdown or error dispose scoped listeners, interrupt pending display work and clear the slot. Fence stale callbacks by generation. No UI failure may cancel maintenance.

### Observing other sessions

After activation, merge local snapshots with shared owner records for the active storage identities only. Read on status requests or via an owned, throttled refresh while following work. Validate generation and lease freshness before presenting counts. Distinguish remote, local, recovering and unknown states; never expose the lease token, process identifier or filesystem path. A failed read leaves progress unknown, not complete. Dispose refresh work on scope change, shutdown or replacement. A paused observer never releases or cancels a remote owner's work.

## Risks / Trade-offs

Session-local pause cannot stop other Pi instances. Say so in command help. A new session starts unpaused. Removing the command requires no data migration.
