# Design

## Context

The startup scheduler calls needsBackfill before its timer. The pass then enumerates again, sorts changed files and holds the per-database queue. Lazy preparation joins it.

## Goals / Non-Goals

Keep the first prompt and guarded calls independent of discovery. Preserve newest-first ordering, retention, exclusions, projection invalidation, and existing publication checkpoints. Do not replace the parser.

## Decisions

1. Fork discovery with the lifecycle task owner after persistence is ready. Remove the lazy history join, not the shared store preparation barrier. Mark coverage pending before scheduling. Keep unused lazy startup and anchor search free of database access.
2. Walk directories asynchronously, checking interruption and yielding every 8 ms even on skip paths. Scan the active project first; prioritize it for equal modification times. Collect changed metadata once in a newest-first heap, reuse it across 50-file passes and recheck before each import. Do not loop on a permanently bad path. Report counts during discovery, then processed versus eligible; coalesce UI changes at most once per second.
3. Serialize ownership by canonical database using the existing lease mechanism. Contenders observe progress or defer and recheck after release. Share compatible discovery and publication with manual callers, then run only outstanding full-import work including damaged candidates. Serialize other roots separately behind the writer. Do not close a borrowed handle. Release the local queue between batches for live writes and search.
4. Keep session_files and existing offsets as the only durable file checkpoints. Only advance last_session_backfill on a clean drain. Mark partial coverage in the tool result and renderer without replacing validation strings. On cancellation, failure or close, abort traversal, close directory handles, discard staging, stop UI updates and release leases in bounded finalizers. Stop retries before the existing five-second shutdown join; fence late callbacks from closed storage.

### Cross-process ownership

Acquire the index lease before touching history directories. Publish an opaque run generation, scope fingerprint (root, projection, retention policy and exclusions), counters and phase at batch boundaries. A follower observing completion of a matching generation reuses it without scanning again. Different scopes must not share completion. Keep live writes outside the import lease, preserving per-file publication checks.

Use a renewable lease and bounded, jittered checks owned by the session. After expiry or release, elect one successor atomically and resume from published file checkpoints. Check the generation in the transaction publishing rows, progress or completion so a suspended former owner cannot overwrite newer work. Release on failure, shutdown or pause; interrupt follower waits without cancelling the owner.

## Risks / Trade-offs

More I/O can compete with live writes. Yield to them and measure event-loop delay separately from throughput. Metadata costs O(changed files); a global newest-first guarantee requires finishing discovery before import. Reverting restores the blocking join without a data migration.
