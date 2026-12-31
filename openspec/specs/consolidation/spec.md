# consolidation Specification

## Purpose
Automatic and manual consolidation of memory, user-profile, failure, and project stores so that stores over their capacity goal are merged or pruned through an LLM pass without blocking a memory write inline.

## Requirements

### Requirement: Consolidation targets and labels
The extension SHALL consolidate each store by target (`memory`, `user`, `failure`) and optionally the active project store, labelling prompts as "Memory", "User Profile", "Failure Memory", or "Project Memory" and instructing the child to use `Target: '<toolTarget>'` (`memory`, `user`, `failure`, or `project`).

#### Scenario: Per-target prompt content
- **WHEN** consolidation is triggered for target `memory`, `user`, `failure`, or tool target `project`
- **THEN** the prompt contains the target's current entries
- **AND** labels the section "Memory", "User Profile", "Failure Memory", or "Project Memory" respectively
- **AND** includes an instruction to use `Target: '<toolTarget>'` in the child's memory tools (followed by the scope-guard lines when the round presents a slice)

#### Scenario: Failure entries come from all failure entries
- **WHEN** target is `failure`
- **THEN** the entries presented are all failure entries
- **AND** the prompt tells the child to use `memory_add`, `memory_replace`, or `memory_remove` with `Target: 'failure'`

### Requirement: Capacity goal and store-health measurement
The extension SHALL treat the capacity goal as `memoryCharLimit` for memory, `userCharLimit` for user, twice `memoryCharLimit` for failure, and the project store's own limit for project memory, measured as the joined entry string length including metadata, and SHALL treat a store at or below its goal (or an empty store) as needing no consolidation.

#### Scenario: Healthy store is a clean no-op
- **WHEN** chunked consolidation is triggered on a store whose encoded size is at or below its capacity goal, or whose entry list is empty
- **THEN** no child process is spawned
- **AND** the result is `{ consolidated: true, rounds: 0 }` with no error

#### Scenario: Over-chunk but under-goal store is a no-op
- **WHEN** the encoded store size exceeds the chunk prompt budget but not the capacity goal
- **THEN** no child process is spawned and consolidation reports success with zero rounds

### Requirement: Consolidation configuration defaults and bounds
The extension SHALL default `consolidationTimeoutMs` to 180000, `consolidationChunking` to false, `consolidationChunkChars` to 4000 with a floor of 500, `consolidationUsageSignals` to true, `overflowGraceMs` to 180000, `memoryOverflowStrategy` to `auto-consolidate`, and `autoConsolidationWarnOnFailure` to true, and SHALL warn when `consolidationTimeoutMs` is set below 180000.

#### Scenario: Invalid chunk size falls back to default
- **WHEN** `consolidationChunkChars` is missing, non-finite, or below 500
- **THEN** the effective chunk budget is 4000 characters

#### Scenario: Chunk size at or above floor is honored
- **WHEN** `consolidationChunkChars` is a finite number greater than or equal to 500
- **THEN** the effective chunk budget is that value

#### Scenario: Legacy alias resolves overflow strategy
- **WHEN** `memoryOverflowStrategy` is omitted
- **THEN** the strategy is `auto-consolidate` if `autoConsolidate` is true, otherwise `reject`

#### Scenario: Low timeout warns
- **WHEN** config sets `consolidationTimeoutMs` below 180000
- **THEN** a warning is logged but the configured value is honored

### Requirement: Single-shot subprocess consolidation
Outside policy-only overflow sweeps, the extension SHALL when `consolidationChunking` is false run exactly one subprocess consolidation over the whole store with the configured timeout, regardless of store health, and SHALL treat a zero exit as success only in this legacy path.

#### Scenario: Single-shot runs one child with full prompt
- **WHEN** `consolidationChunking` is false and consolidation is triggered on a non-empty store
- **THEN** one child is spawned with the full unscoped entry list and the configured timeout
- **AND** a zero exit code returns `{ consolidated: true }`

#### Scenario: Single-shot non-zero exit reports failure
- **WHEN** the child exits non-zero
- **THEN** consolidation returns `{ consolidated: false, error }` describing the exit code and bounded stderr

#### Scenario: Single-shot timeout names chunking remedy
- **WHEN** the child is terminated by timeout or cancellation and the prompt entries exceed the chunk budget
- **THEN** the error includes a message stating the store exceeds `consolidationChunkChars` and suggesting enabling `consolidationChunking`

### Requirement: Chunked rounds and chunk slicing
Outside policy-only overflow sweeps, the extension SHALL when `consolidationChunking` is true split work into at most 6 successful rounds, presenting whole entries whose joined prompt length fits the chunk budget, allowing an entry larger than the chunk budget to travel alone, and presenting the whole remaining store unscoped when it fits one prompt.

#### Scenario: Chunk packer respects budget
- **WHEN** entries are packed into a chunk of `chunkChars` characters
- **THEN** entries are added in order while the joined length with `\n§\n` delimiters stays within budget
- **AND** an entry larger than the budget is returned alone
- **AND** an entry exactly equal to the budget after delimiters is kept

#### Scenario: Scope guard only on chunked slices
- **WHEN** a round presents only a slice of a larger store
- **THEN** the prompt states the pass covers only the listed entries and forbids adding, modifying, or removing entries not listed
- **AND** when the remaining store fits one prompt, the round presents all remaining entries without the scope guard
- **AND** a single-shot prompt never contains the scope guard

#### Scenario: Round cap bounds work
- **WHEN** a store never shrinks across rounds in chunked mode
- **THEN** at most 6 rounds run
- **AND** consolidation reports failure with a message that the store could not be shrunk toward its capacity goal

#### Scenario: Walk advances past no-progress slices
- **WHEN** a chunked round completes without reducing usage
- **THEN** the walk advances past that slice instead of repeating it
- **AND** a decisive whole-store round that shrinks nothing stops the loop with a note to consider manual pruning

### Requirement: Shared consolidation time budget
Outside policy-only overflow sweeps, the extension SHALL share one overall time budget equal to `consolidationTimeoutMs` across all chunked rounds, giving each round the smaller of the configured timeout and the remaining budget, and SHALL stop before starting a round when less than 10000 ms remains.

#### Scenario: Round timeouts shrink with remaining budget
- **WHEN** multiple chunked rounds run within one trigger
- **THEN** each later round receives a strictly smaller timeout than the previous round as budget is consumed

#### Scenario: Insufficient budget stops before first child
- **WHEN** less than 10000 ms remain before a round
- **THEN** no child is spawned for that round
- **AND** the error notes the consolidation time budget in milliseconds is exhausted and asks to retrigger consolidation

### Requirement: Chunked round progress, reload, and persistence
Outside policy-only overflow sweeps, the extension SHALL reload each store from disk after every chunked round, measure progress by encoded usage decrease, count only completed rounds as `rounds`, and persist any real shrink even when a later failure occurs.

#### Scenario: Store reloads after each round
- **WHEN** a chunked round completes
- **THEN** the store is reloaded from disk before usage is re-measured and before deciding the next round

#### Scenario: Goal reached ends cleanly
- **WHEN** a successful round brings usage to or below the capacity goal
- **THEN** consolidation returns `{ consolidated: true }` without `partial` and without an error

#### Scenario: Goal met after earlier notes still partial
- **WHEN** progress was made but a note was recorded (for example an out-of-scope disappearance) or usage remains above goal
- **THEN** consolidation returns `consolidated: true`, `partial: true`, the completed `rounds` count, and the joined notes in `error`

#### Scenario: Shrink then failure is partial progress
- **WHEN** a round shrank the store on disk and then exited non-zero or was terminated
- **THEN** consolidation returns `consolidated: true`, `partial: true`
- **AND** the error includes the failure description and that the failing round still shrank the store
- **AND** the on-disk shrink remains

#### Scenario: Failure before any progress is total failure
- **WHEN** a round fails without shrinking and no round has shrunk the store in this run
- **THEN** consolidation returns `consolidated: false` with the failure description
- **AND** when one or more earlier rounds had completed (all without shrinking), the error adds the number of earlier rounds and asks to retrigger consolidation

#### Scenario: Reload failure stops the walk
- **WHEN** reloading from disk fails after a round
- **THEN** the walk stops and the error notes that memory could not be reloaded after a consolidation round

#### Scenario: Abort between rounds stops the walk
- **WHEN** the abort signal is aborted between rounds
- **THEN** no further round starts and the error notes that consolidation was aborted between rounds

### Requirement: Out-of-scope deletion reporting
Outside policy-only overflow sweeps, the extension SHALL detect entries that disappear during a chunked round without being part of the presented slice, report their count in the error notes, and never re-add them.

#### Scenario: Rogue out-of-scope deletion is reported
- **WHEN** an entry not presented in the round is no longer present after the reload
- **THEN** the round result note includes that out-of-scope entries disappeared (by the child or a concurrent writer)
- **AND** the deleted entry is not resurrected

### Requirement: Consolidation lock and cross-session deferral
The extension SHALL serialize subprocess consolidation per target, tool target, and storage identity, using a lock that goes stale after 45000 ms and is heartbeated every 10000 ms, polling for up to 5000 ms on contention, and SHALL defer when the lock remains unavailable.

#### Scenario: Duplicate trigger defers
- **WHEN** another trigger holds the consolidation lock for the same target and store after the wait window
- **THEN** the caller returns `{ consolidated: false, deferred: true }` with an error stating consolidation is already in progress in another session
- **AND** no second child is spawned

#### Scenario: Transient contention waits
- **WHEN** the lock is released within the wait window
- **THEN** the waiting caller proceeds to run its own consolidation instead of failing

#### Scenario: Queued caller skips unnecessary child when space was freed
- **WHEN** a caller waited on another session's lock and the reloaded store is smaller than before
- **THEN** it returns `{ consolidated: true }` without spawning another child
- **AND** if the reload succeeded but storage did not shrink, it consolidates the freshly reloaded entries
- **AND** if the reload failed, it consolidates the entries it had read before waiting

#### Scenario: Distinct stores run concurrently
- **WHEN** two triggers target the same `project` tool target but different store directories
- **THEN** both spawn their own consolidation children concurrently

#### Scenario: Lock location and wait window are configurable
- **WHEN** `PI_HERMES_CONSOLIDATION_LOCK_DIR` or `PI_HERMES_CONSOLIDATION_LOCK_WAIT_MS` is set
- **THEN** the lock directory or non-negative wait milliseconds use that value
- **AND** when `PI_HERMES_CONSOLIDATION_LOCK_DIR` is unset, the lock directory defaults to `<agentRoot>/pi-hermes-memory/.consolidation-locks`
- **AND** an invalid wait value falls back to 5000 ms

### Requirement: Direct-transport consolidation
Outside policy-only overflow sweeps, the extension SHALL use in-process direct consolidation when a direct context is supplied and transport is `direct`, requiring a positive applied operation count for success, and SHALL fall back to the subprocess path unless the direct completion is an empty response.

#### Scenario: Applied operations counts as success
- **WHEN** direct consolidation returns ok with at least one applied operation
- **THEN** consolidation returns `{ consolidated: true }` without spawning a child
- **AND** the request requires an atomic shrink and expects the requested target

#### Scenario: Zero applied falls back to subprocess
- **WHEN** direct consolidation returns ok with zero applied operations
- **THEN** the subprocess path runs

#### Scenario: Failed or thrown direct pass falls back
- **WHEN** direct consolidation returns not ok or throws
- **THEN** the subprocess path runs without propagating the error

#### Scenario: Empty completion is terminal
- **WHEN** direct consolidation reports ok with zero applied operations and reason `empty_response`
- **THEN** no subprocess is spawned and no lock is acquired
- **AND** the result is `consolidated: false` with an error that the model returned an empty completion and no consolidation was attempted

#### Scenario: No direct context skips direct path
- **WHEN** no direct context is available
- **THEN** direct consolidation is not attempted and the subprocess path runs

#### Scenario: Automatic consolidation never uses direct transport
- **WHEN** automatic cap-enforced consolidation runs, even with transport configured as `direct`
- **THEN** no direct context is supplied and the subprocess path is used
- **AND** only `/memory-consolidate` supplies a direct context

### Requirement: Subprocess invocation and override retry
Outside policy-only overflow sweeps, the extension SHALL invoke the consolidation child with `pi -p --no-session`, passing configured model and thinking overrides when present, and SHALL retry once without those overrides only when the first child fails for model-resolution reasons.

#### Scenario: Override invocation and fallback retry
- **WHEN** a model override is configured and the first child fails with a model-resolution error such as "model not found"
- **THEN** a second child runs without `--model` or `--thinking` but with the same prompt
- **AND** only model-resolution failures trigger the retry; generic failures do not

#### Scenario: Failure messages are bounded
- **WHEN** a child exits non-zero
- **THEN** the reported error contains "Consolidation process exited with code <code>: <stderr>" with stderr cleaned of model-scope startup warnings and truncated to 200 characters
- **AND** a killed child or exit codes 124 or 143 reports "Consolidation subprocess was terminated (likely timeout or cancellation). Timeout: <ms>ms. Raise consolidationTimeoutMs if consolidation legitimately needs longer."

#### Scenario: Child invocation environment
- **WHEN** a consolidation child is spawned
- **THEN** the invocation passes no session working directory and no active-model argument
- **AND** only configured model and thinking overrides select a model

#### Scenario: Thrown errors are reported or deferred
- **WHEN** the subprocess call throws
- **THEN** a stale extension-context error returns `{ consolidated: false, deferred: true }` explaining the session was replaced or reloaded and consolidation will run on the next write
- **AND** any other thrown error returns `{ consolidated: false }` with `Consolidation failed: <message>` truncated to 200 characters

### Requirement: Usage signals in consolidation prompts
The extension SHALL include per-entry `memory_search` recall signals in consolidation prompts when a database is available and `consolidationUsageSignals` is not false, bounded to 20 tracked and 20 never-recalled lines with 80-character excerpts, and SHALL omit the section when no presented entry has recorded recalls.

#### Scenario: No tracking data leaves prompt unchanged
- **WHEN** the database has no recorded recalls for any presented entry, or no database is provided, or `consolidationUsageSignals` is false
- **THEN** the prompt contains no usage-signals section

#### Scenario: Recalled and never-recalled entries annotated
- **WHEN** at least one presented entry has recall data
- **THEN** the section header "--- Usage Signals (memory_search recall tracking) ---" appears
- **AND** recalled entries show `recalled <N>x, last <YYYY-MM-DD>: "<excerpt>"`
- **AND** entries without recalls show `never recalled: "<excerpt>"`
- **AND** the section ends with guidance that signals are tie-breakers, not removal orders

#### Scenario: Section caps large stores
- **WHEN** more than 20 entries are recalled in the presented batch
- **THEN** the tracked half is sorted by recall count descending and capped at 20 lines
- **AND** the remainder is summarized in one line counting the omitted recalled entries
- **AND** more than 20 never-recalled entries are likewise capped with a summary line
- **AND** excerpts collapse whitespace and truncate to 80 characters with an ellipsis

#### Scenario: Only presented batch is annotated
- **WHEN** chunked consolidation runs multiple rounds
- **THEN** each round annotates only the entries in its presented batch
- **AND** the direct-transport prompt embeds the same section for the whole store

#### Scenario: Usage lookup fails open
- **WHEN** the recall lookup fails
- **THEN** consolidation continues without usage signals

### Requirement: Automatic consolidation on cap-enforced writes
The extension SHALL apply `memoryOverflowStrategy` when a cap-enforced write (a store whose `memoryMode` is not `policy-only`) would exceed its limit, supporting `auto-consolidate`, `reject`, and `fifo-evict`, and SHALL trigger the registered consolidator only for `auto-consolidate` once the overflow grace window has elapsed.

#### Scenario: Reject strategy refuses without consolidation
- **WHEN** strategy is `reject` and a write would exceed the limit
- **THEN** the write fails with a capacity error and the consolidator is not called

#### Scenario: Fifo-evict strategy rotates oldest entries
- **WHEN** strategy is `fifo-evict` and a write would exceed the limit
- **THEN** oldest entries in file order are evicted until the new entry fits
- **AND** the result reports evicted entries and count, and the consolidator is not called

#### Scenario: Missing consolidator or reject strategy runs nothing
- **WHEN** an over-limit write occurs under `auto-consolidate` with no consolidator registered, or under a strategy that resolves to `reject`
- **THEN** the write fails with the capacity error and no consolidation runs

#### Scenario: Auto-consolidate defers during the grace window
- **WHEN** an over-limit write occurs under `auto-consolidate` with a consolidator registered and `overflowGraceMs` is greater than 0
- **THEN** the first refusal records the overflow time and reports that automatic consolidation is deferred
- **AND** every refusal before `overflowGraceMs` (default 180000 ms) has elapsed since that recorded overflow reports the same deferral and does not call the consolidator
- **AND** when `overflowGraceMs` is 0, the grace window is never active and the consolidator is called on the first refusal

#### Scenario: Auto-consolidation runs after grace and retries once
- **WHEN** the grace window has elapsed and an over-limit write triggers a registered consolidator that succeeds
- **THEN** the store reloads from disk and the add is retried once
- **AND** if the retry still fails with a capacity error, the error notes whether consolidation was partial (with its reason) or ran without freeing enough space
- **AND** a successful write under the enforced cap clears the recorded overflow window, while a duplicate add does not restart that window

#### Scenario: Auto-consolidation failures are surfaced
- **WHEN** the consolidator returns `consolidated: false`
- **THEN** the original capacity error is preserved and appended with `Auto-consolidation attempted but failed: <reason or "no reason reported">`
- **AND** when the consolidator is deferred, the error says another session is consolidating and asks to retry in a moment
- **AND** when the consolidator throws, the error includes `consolidator threw` and the message
- **AND** when reload after consolidation throws, the error reports that reloading memory failed

### Requirement: Policy-only overflow episodes
The extension SHALL record overflow episodes in `.overflow-episodes.json` next to the memory files, keyed by storage identity, with `openAt` and `cooldownUntil`, only when the store is policy-only, a consolidator is registered, and the strategy is `auto-consolidate`, and SHALL never run consolidation inline on a write.

#### Scenario: Episode tracking is gated
- **WHEN** the store is cap-enforced, has no consolidator, or uses strategy `reject` or `fifo-evict`
- **THEN** no overflow episode is recorded and no overflow advisory is added to write results

#### Scenario: Episode sidecar is atomic and fail-open
- **WHEN** the overflow episode file is missing, unreadable, or corrupt
- **THEN** reads return an empty state
- **AND** writes replace the file atomically via temp file and rename, dropping entries that are neither open nor cooling down
- **AND** sidecar failures never fail a memory write

#### Scenario: Crossing the goal opens one episode
- **WHEN** a successful policy-only mutation under the gated conditions leaves a target above its goal and no episode is open and any cooldown has passed
- **THEN** an episode is opened with the current wall-clock time as `openAt`
- **AND** further writes while the episode is open do not open another or run consolidation inline
- **AND** a successful write that leaves the store at or below the goal closes the open episode

#### Scenario: Overflow advisory describes state
- **WHEN** a successful policy-only add under the gated conditions leaves the store over its goal
- **THEN** the add result message includes an advisory with current usage and goal
- **AND** the advisory says an overflow episode is recorded and auto-consolidation runs at the next session start if an episode is open
- **AND** if cooling down, it says the next episode arms after the cooldown
- **AND** otherwise it says consolidation is never run inline on a write
- **AND** add, failure-add, replace, and remove results do not receive the advisory in any other case

### Requirement: Lifecycle overflow sweep
The extension SHALL at session start (and once per newly bound project store) run an overflow sweep for policy-only stores that have a consolidator and strategy `auto-consolidate`, acting only on episodes older than `overflowGraceMs` and closing only completed, exhausted or terminally failed episodes with a 30-minute cooldown.

#### Scenario: Sweep gates and grace window
- **WHEN** the store is cap-enforced, has no consolidator, or is not `auto-consolidate`
- **THEN** the sweep does nothing
- **AND** an open episode younger than `overflowGraceMs` is left untouched

#### Scenario: Sweep acts on each eligible target once
- **WHEN** an episode is past its grace window
- **THEN** the sweep attempts consolidation for that target and on terminal outcomes closes the episode and sets `cooldownUntil` to now plus 30 minutes
- **AND** the result counts attempted, consolidated, deferred, and failed targets and includes advisory notes
- **AND** a successful consolidation reloads the store; a deferred result is counted as deferred and noted, not treated as an error
- **AND** a consolidator that throws is caught and reported as failed with no space freed
- **AND** a store in cooldown that stays over goal cannot re-arm until the cooldown expires

### Requirement: Automatic consolidation failure warning
The extension SHALL log a warning for automatic consolidation when `autoConsolidationWarnOnFailure` is true and consolidation either did not succeed or was partial, and SHALL not warn for deferred runs.

#### Scenario: Warning selection
- **WHEN** automatic consolidation returns `consolidated: false` or `partial: true`
- **THEN** a warning is logged unless `autoConsolidationWarnOnFailure` is false
- **AND** a deferred result logs an informational deferral instead of a warning

### Requirement: Bounded automatic proposal batches
Policy-only overflow sweeps SHALL always request proposals without mutation tools, regardless of consolidationChunking. Each trigger SHALL share consolidationTimeoutMs across at most six requests including up to two transient retries, stop below 10 seconds remaining and limit each request to 45 seconds or the remaining budget, whichever is less.

#### Scenario: Upgrade with chunking disabled
- **WHEN** an existing eligible overflow episode opens with consolidationChunking false
- **THEN** the sweep uses scoped proposals while manual legacy consolidation remains single-shot

#### Scenario: Slow response
- **WHEN** a request times out with budget remaining
- **THEN** the next request uses a smaller whole-entry batch when possible and stays within the request and retry limits

#### Scenario: Budget exhausted
- **WHEN** less than ten seconds remain with eligible batches pending
- **THEN** the episode pauses without consuming the terminal cooldown or warning twice

### Requirement: Scope and revision checks
The extension SHALL accept only unambiguous edits to presented entries in the same target, scan and fence prompt data, scan replacements and atomically publish only a net decrease in encoded usage against the reviewed revision. Invalid or stale proposals SHALL never mutate memory.

#### Scenario: Concurrent mutation
- **WHEN** another writer changes the store during review
- **THEN** the proposal is discarded and future work uses the current revision

#### Scenario: Unsafe proposal
- **WHEN** a proposal includes one valid merge and one out-of-scope deletion
- **THEN** neither edit lands

#### Scenario: Unsafe content
- **WHEN** a replacement fails content scanning
- **THEN** the entire batch is rejected

#### Scenario: Distinct facts
- **WHEN** a full pass finds no valid shrink
- **THEN** memory is preserved and the episode enters cooldown

### Requirement: Restartable sweep progress
Automatic sweeps SHALL persist progress by storage identity and target without storing entry text in checkpoints. Restart SHALL reconcile pending commits before requesting further edits. Cancellation and lock contention SHALL leave work eligible without counting as provider failures.

#### Scenario: Crash before publication
- **WHEN** the process stops after recording intent but before replacing memory
- **THEN** the original entries remain eligible

#### Scenario: Crash after publication
- **WHEN** the process stops after replacement but before advancing progress
- **THEN** restart recognizes the committed revision and does not repeat the edit

#### Scenario: Lease busy
- **WHEN** another session owns the target
- **THEN** the losing sweep starts no request and does not close the episode

#### Scenario: Shutdown during proposal
- **WHEN** shutdown cancels a pending request
- **THEN** no proposal is committed and the next session can continue

### Requirement: Single actionable sweep outcome
Automatic sweeps SHALL distinguish known cancellation, elapsed deadline, unknown termination, provider refusal and storage failure. They SHALL emit at most one warning per failed target per trigger, honor autoConsolidationWarnOnFailure and never claim a timeout or zero progress without evidence.

#### Scenario: Rejected credentials
- **WHEN** authentication fails with warnings enabled
- **THEN** one diagnostic appears without retries or a duplicate sweep note

#### Scenario: Unknown termination
- **WHEN** a child exits unexpectedly without cancellation or deadline evidence
- **THEN** the diagnostic does not assert timeout or recommend increasing the timeout

### Requirement: Cooperative automatic consolidation
Only the current owner of a store and target SHALL publish a merge or advance its episode. Other automatic sweeps SHALL observe silently, reuse completion and compete for takeover only after owner loss or release. An explicit consolidation request during that sweep SHALL show progress rather than start duplicate work.

#### Scenario: Shared target under load
- **WHEN** five processes trigger the same eligible episode concurrently
- **THEN** one requests proposals and the others emit no contention messages or redundant model calls

#### Scenario: Former owner finishes late
- **WHEN** a suspended owner returns a proposal after takeover even though memory has not changed
- **THEN** its proposal is discarded and it cannot alter the successor's progress, cooldown or ownership

#### Scenario: Concurrent foreground write
- **WHEN** a permitted memory write arrives while the owner is waiting for a model
- **THEN** the write can commit without waiting for the model and the stale proposal cannot overwrite it

#### Scenario: Manual request observes active sweep
- **WHEN** a user runs /memory-consolidate while another process is merging the same target
- **THEN** the command shows that target's available progress without starting a competing merge
