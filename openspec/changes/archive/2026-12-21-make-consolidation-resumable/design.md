# Design

## Context

The policy-only sweep passes no direct context. A mutating child can exit after writes; the sweep records cooldown even on contention and reports the same outcome twice.

## Goals / Non-Goals

Constrain automatic sweeps only. Preserve the frozen snapshot, legacy manual and cap-enforced paths, model selection, grace window and store format. No daemon or new package.

## Decisions

1. Under the existing heartbeat lease, re-read the episode and storage revision. Record versioned state in extension_metadata keyed by canonical storage identity, target and episode opening time. Store only opaque entry digests, revision, cursor, retry count, next eligibility and outcome. Missing state starts from disk; malformed state forces reconciliation. Never start an untracked merge if persistence is unavailable.
2. Request structured proposals via a tool-free completion using the existing provider context when supported, otherwise an isolated no-tools, no-extensions child with bounded structured output. Never fall back to a mutating child. Fail closed if isolation is unavailable. Scan and fence inputs. Start at min(2000, consolidationChunkChars), halve on timeout to 500, grow by 25% after two fast successes up to the configured ceiling. Keep oversized entries whole. Advance past no-op batches and stop after one unproductive traversal.
3. One Effect Clock deadline includes lock wait, model fallback and jittered backoff. Use the watchdog for child deadlines and cancellation. Persist retry consumption before retrying timeout, rate-limit or transient service failure; honor retry-after. Cap at two retries per failing batch across sessions and six requests per trigger. Terminal refusal, invalid output or exhausted retries ends the episode. On budget pause defer until the next eligible session; do not retry immediately.
4. Take the Markdown mutation lock only for commit. Verify lease ownership, revision, target and exact batch identities. Reject ambiguous, unsafe or nonshrinking changes. Persist a pending record with before/after file digests and next cursor before atomic rename. Finalize progress after publication. On restart, matching after means advance, before means replan, otherwise invalidate stale work. Never restore stale bytes. Reconcile terminal state with the episode under lock before clearing metadata. Remove obsolete records on completion or episode replacement.
5. Return one typed outcome to the sweep for reporting. Reload after publication, including partial progress. Use bounded scoped releases for both locks, heartbeat, child cancellation, timers and temporary files on success, failure, interruption and shutdown. No transaction or Markdown lock spans model I/O.

### Owner loss during a merge

Reuse the consolidation lease key for the exact store and target, not the working directory. For automatic work, suppress the contention note and observe the current generation. Publish sanitized progress at batch boundaries. A matching completed generation ends observation without another model call. After a lost heartbeat, use bounded jitter and atomic acquisition, then reread the episode, checkpoint and authoritative file. Cancel observation on local pause or close.

Serialize takeover and commit with the same short per-store mutation lock. Under that lock, verify the lease token and revision before rename, and fence checkpoint, episode and progress updates. A token check outside the critical section would allow takeover between check and rename. Never hold this lock while polling or calling the model. A replaced owner discards its response and cannot release the successor's lease. Explicit consolidation encountering the same active sweep reports progress instead of duplicating it; a refused cap-enforced write must still report that it was not saved.

## Risks / Trade-offs

More requests may cost more and small batches miss cross-batch duplicates. Preserve facts over hitting a target. Existing installs need no schema migration. On rollback old versions ignore metadata and read authoritative Markdown; stop outstanding owners before downgrade.
