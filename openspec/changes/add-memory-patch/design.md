## Context

#322 predates verified publication. Its matching regressions are useful; its write implementation is not. The store now owns locking, cancellation, retries, atomic publication, read-back and observer notification.

## Goals / Non-Goals

Edit one decoded fragment without resending sibling facts. Keep whole-entry replace and remove intact. Do not introduce a second writer, a new identity field or an automatic merge of concurrent edits.

## Decisions

1. Register an interactive tool in src/tools/memory-tool.ts with the same target routing and guarded initialization as replace. Keep the three maintenance names and child argv unchanged: appending to MEMORY_WRITE_TOOL_NAMES would silently expand the child contract. Test registration and the child subset independently.
2. Call runTargetMutation with a synchronous planPatch returning nextEntries. Match the supplied text literally across decoded bodies first. Only zero matches permit removing a recognized search label for the requested target; never trim arbitrary bracketed prose. Count overlapping occurrences. Splice by offsets, not replacement patterns. For deletion only, collapse one doubled ASCII space at the join.
3. Scan the assembled body before storage. Reject a standalone § line including at either boundary after line-ending normalization. Check the candidate through the existing encoding and decoding rules for one entry with the intended body, creation date and scope. Compare decoded identities for duplicates and encoded usage for capacity. Preserve normal outer whitespace normalization. Do not publish a no-op; use the verified no-change receipt.
4. Keep the first matched decoded body and scope as a precondition local to this call. On each retry, recompute uniqueness on the fresh snapshot and require that same original identity and fragment. Never switch to another entry or reinterpret the lookup on retry. If invalidated, return a conflict and reconcile; do not infer success from the presence of new_text. Replacing Fridays with Fridays only is not idempotent. A surviving planned change plus an unrelated edit is already acknowledged by verified publication, without replay.
5. Let the shared mutation path own its original attempt and at most two retries, existing cancellation and error handling, final receipt and SQLite observer. No new resources: the existing scoped lock and temporary-file cleanup remain responsible for release on success, error, interruption and shutdown. No extra timer, worker or database handle.

## Risks / Trade-offs

A concurrent edit elsewhere in the same entry requires a fresh lookup and user retry. This is preferable to duplicating a change or overwriting the other edit. Editing another entry remains safe. Removing the interactive registration rolls back the feature without converting stored data.
