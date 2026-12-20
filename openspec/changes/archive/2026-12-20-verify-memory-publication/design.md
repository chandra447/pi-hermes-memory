## Context

Issue #294 reports two related failures: `memory_add` can return success while the post-publish read used for the receipt and SQLite mirror no longer contains the planned change, and recovery snapshots holding entries absent from the live store are pruned by age/count/byte retention with no signal. PR #330 (`joshua-zyy`) fixes the receipt window and isolates write attempts; adapt that work with attribution and extend retention conservatively without a permanent journal.

The store loads through jiti on every Pi start, runs on Node and Bun, and keeps lazy startup I/O-free until a guarded call. Writes are serialized per canonical target path by the existing Markdown mutation lock; different targets mutate concurrently.

## Goals / Non-Goals

- Never acknowledge success unless the same post-publish disk read used for the receipt and observer proves planned identity changes survived.
- Keep conflicting-edit retries bounded, preserve external edits, and re-derive each retry from fresh disk truth.
- Prefer keeping artifacts with entries absent from the live file when existing retention limits force a choice, without extending any retention cap or adding a journal/hot-path write.
- Keep existing tests (except the delimiter known-limitation assertion now requiring rejection), messages, APIs, storage formats, lazy startup, and startup timing intact.

## Decisions

### Verified receipt and mutation observer

- `runTargetMutation` calls the existing `syncTargetFromDiskIfChanged(target)` seam at the start of each attempt, snapshots the resulting entries and fingerprint, and plans from that attempt-local snapshot. Plans are pure (no store reload); reloads by another caller must not alter an in-flight plan. Preserve method seams existing tests patch (`saveToDisk(target)`, `syncTargetFromDiskIfChanged`, `readFileState`, `preserveConflictFile`, `unlinkPublishedTempLink`, `recoveryPathFor`, `retiredRecoveryPathFor`).
- Pin attempt entries and expected fingerprint per target while calling `saveToDisk(target)` so a concurrent reload cannot change what is written; existing `saveToDisk` publish/rollback/recovery logic stays intact. Each target's pin is cleared in `finally` so concurrent mutations of different targets on one store stay safe.
- `finalizeTargetMutation` performs the single post-publish `readFileState` used for receipt fields (`entry_count`, `usage`, extras), in-memory reconciliation, and the one observer call. Success proves either the published fingerprint matches that read or the planned changes survive by entry identity (`before` vs planned `after` vs read entries): planned adds/replacements present, planned removals absent by identity. Unrelated external edits are kept without republishing.
- If a planned change vanished, throw the named internal conflict marker (retry up to `MAX_EXTERNAL_WRITE_RETRIES = 2`, total three attempts). Plan failures after a retry (no match, duplicate, cap) return that plan's failure without publishing stale entries. Check cancellation before each attempt and retry, returning `Memory mutation cancelled.` with `error_code: "cancelled"`.
- A duplicate no-op plan returns `success` without `nextEntries`; before acknowledging it, `finalizeTargetMutation` verifies the planning fingerprint exactly (`exactFingerprint: true`) through the same final read used for the observer. A mismatch throws the conflict marker and retries planning against new disk truth, so a changed file can turn a stale duplicate into a real add. Cancellation after a conflict calls `finalizeTargetMutation` with the cancelled failure result so stored entries and the observer reconcile from final disk state without stale optimistic entries.
- Plans reject any content containing `ENTRY_DELIMITER` (`\n§\n`) before publish: add, replace, batch-plan add/replace, and failure builds (content plus appended failure segments). The error is `Content cannot contain the entry delimiter (\n§\n).`; disk and entries stay unchanged.
- In enforced mode, if the verified final entries exceed the limit after an unrelated external edit, return the new `Memory is at <current>/<limit> chars after an external change; this update was not acknowledged.` failure with `error_code: "cap_exceeded"` and the same-read entries/observer, without another publish. Existing repeated-change error text and those observer/entry reconciliation rules stay unchanged.
- Keep `success: false` result values (not throws) for expected per-attempt failures; unexpected filesystem/save errors keep rejecting after reconciling in-memory entries to disk, matching existing tests.

### Entry identity

- Identity key = decoded text + optional `project64` scope (null when absent), ignoring `created`, `last`, metadata-comment spacing, and legacy metadata absence. Decode reuses the existing entry metadata parser; no format change.
- Use identity for survival comparison in receipt verification and for artifact-vs-live entry comparison. Never use raw bytes, metadata comment text, or artifact filename timestamps as identity; retention ordering remains filesystem mtime/count/bytes.

### Conservative absent-entry artifact retention

- No journal, tombstones, stable IDs, or extra writes. Before retention unlinks a retired or conflict artifact, compare its entries (by identity) with the live target entries; an artifact is **absent-bearing** if it contains an entry whose identity is not in the live entries.
- Preserve existing hard guarantees: active recovery grace/count/byte policy and ordering stay unchanged; retired artifacts older than 30 days and conflict artifacts older than 30 days are still unlinked; all category count/byte caps (32 files / 64 MiB, etc.) and symlink/non-regular exclusions stay exactly as before.
- Where count or byte limits force a deletion among age-eligible retired or conflict artifacts, prefer retaining absent-bearing artifacts: if an absent-bearing candidate would be unlinked and the budget is full, find the oldest retained present-only artifact whose removal frees enough count/bytes, unlink that present-only artifact instead, and keep the absent-bearing candidate. If no present-only artifact can be swapped out, unlink the candidate normally. This keeps totals within the existing caps without changing the active recovery "keep newest" rule.
- Retained artifacts are never parsed back into `MEMORY.md`/`USER.md`/`failures.md`; live bytes are never written by retention. Count absent-bearing artifacts retained via preference and absent-bearing artifacts ultimately unlinked (including hard-age removals) for maintenance reporting.
- Artifact content inspection is bounded and lazy: read an artifact only when it is a retention candidate about to be unlinked or considered for a swap, skip content reads when all artifacts fit existing limits, skip files above the existing 64 MiB artifact byte budget or non-regular entries, and rely on existing directory listing/stats otherwise. A read failure treats the artifact as not absent-bearing for preference and never fails a successful write.
- Because no removal history exists, a deliberate `memory_remove`/eviction and an unexplained disappearance look identical: an older artifact holding a deliberately removed entry is treated as absent-bearing and may be preferred. Document this known limitation and include both cases in reported counts without content.

### Typed failure outcomes and maintenance reporting

- Add optional `error_code?: "write_conflict" | "cap_exceeded" | "cancelled"` to `MemoryResult` in `src/types.ts` (authorized additive change); existing error strings and success fields unchanged. Add `error_code` on conflict exhaustion, all enforced-limit failures (including verified over-limit), and cancellation. Internal conflict control flow uses a named `Error` subclass, not message matching.
- Extend `RecoveryMaintenanceResult` with additive `absentEntryArtifactsRetained`, `absentEntryArtifactsDropped`, and `failures: Array<{path, code}>` while keeping `storesMaintained` and `failedStores`. Failure codes: `lock_failed`, `read_failed`, `prune_failed`, `maintenance_failed`; no entry content. `maintainRecoveryFiles` returns per-store counts; a typed maintenance error identifies the failing stage. Store-level failures stay isolated; other stores still sweep and count.
- `maintainRecoveryFiles` calls pruning in strict mode: directory enumeration, artifact inspection, retirement, or removal errors other than `ENOENT` propagate to the `prune_failed` stage instead of being swallowed. Write-path pruning stays best-effort so a successful Markdown write never fails on cleanup.
- Optional timing uses existing `measureLifecycle`/`PI_TIMING` only if added at existing lifecycle boundaries; labels, counts, paths, and durations only, never entry text. No new env var or telemetry.

### Resources and lifecycle

- No new timers, child processes, database handles, or long-lived state. Existing per-target lock scoped by `withMarkdownMutationLock` releases on success, error, cancellation, and shutdown. Artifact reads use ordinary promises resolved within the locked prune call; attempt pins are cleared in `finally`; existing temp files/directories keep their `finally` cleanup. Abort signals are checked between attempts; once a save occurs, verification/observer reconciliation runs to completion under the lock.

## Risks / Trade-offs

- Preferring absent-bearing artifacts can retain a deliberately removed entry's old snapshot in place of a newer present-only snapshot within the same caps. This is the documented tradeoff for having no tombstones/journal; hard age caps and byte/count limits still delete eventually.
- Content inspection on count/byte overflow adds bounded read I/O up to the existing 64 MiB category budget; normal writes with artifacts inside limits perform no artifact content reads and no extra writes.
- Existing tests patch private methods and use shared temp dirs; implementation must preserve the existing seams/signatures and make absent preference inert when contents are all present or all absent while keeping caps. All new test fixtures set isolated absolute temp `memoryDir` and `projectsMemoryDir` before any sweep; the one existing delimiter known-limitation assertion is updated to the new rejected contract and other existing tests remain unchanged.
- A verified post-publish over-limit state fails even though the external edit made it over; no second write overwrites the editor.

## Verification / Guardrails

- New isolated tests first in `tests/store/memory-publication.test.ts`, `tests/store/recovery-orphans.test.ts`, and `tests/store/memory-publication-guards.test.ts`; existing assertions unchanged except the delimiter known-limitation test updated to rejection.
- Test failure cases: vanished add/replacement after publish never acknowledged; bounded three-attempt exhaustion with existing message + `write_conflict`; attempt isolation against `loadFromDisk`; conflict re-plan preserving external edits; plan invalidation; cancellation code and post-conflict reconcile/observer; verified over-limit rejection; duplicate acknowledgement retry when the file changes; delimiter rejection for add/replace/plan/failure; metadata-only external edit accepted by identity; text/scope change changes identity.
- Retention tests: absent artifact preferred over present-only under count and byte caps while totals <= existing caps; hard age limit drops absent artifact and reports dropped; live file unchanged/no resurrection; no new sidecar; deliberate removal indistinguishable known limitation; maintenance counts/typed failure isolation; maintenance prune failure propagation as `prune_failed`; every new test sets temp `projectsMemoryDir`.
- Guardrails: lazy startup/import/construct no I/O; no new dependency; successful mutation adds no new file; no artifact content read when within limits; bounded reads above 64 MiB skipped; `PI_TIMING` logs contain no content; existing `memory-store`, `recovery-maintenance`, lazy-startup suites and `npm run check` pass.

## Attribution

The attempt-isolation, receipt-verification, and write-survival direction comes from contributor PR #330 by `joshua-zyy` (issue #294). Preserve attribution in the implementation (code comment or commit/PR text as Main directs); adapt, do not copy unmodified. Main owns CHANGELOG/README/code-map/CI.
