## MODIFIED Requirements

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

## ADDED Requirements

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
