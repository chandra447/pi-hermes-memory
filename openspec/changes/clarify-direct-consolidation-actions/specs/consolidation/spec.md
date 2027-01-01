## ADDED Requirements

### Requirement: Direct consolidation requests removals and additions
For shortening or merging, direct consolidation SHALL request one `remove` per source using a unique verbatim match, followed by one `add` with the facts to keep. It SHALL put standalone pruning after merges and not offer `replace`. Existing replacement safeguards remain in force.

#### Scenario: Shortening a multi-sentence entry
- **WHEN** a model receives direct consolidation instructions
- **THEN** the instructions describe shortening a single entry without offering replacement in the action list or field descriptions

#### Scenario: Other direct prompts retain replacement
- **WHEN** a model receives direct review, flush or correction instructions
- **THEN** the available actions still include replacement with both the original text match and the new content

### Requirement: Direct failure requests contain one scope
Direct failure consolidation SHALL process one non-empty scope (global or project) at a time, one pass each within budget. Each request SHALL contain only that scope's entries and recall signals, with content checks and prompt fencing preserved. This overrides whole-store presentation and, when `subprocessFallback` is `false`, the single completion in Consolidation without subprocess fallback (#332).

#### Scenario: Interleaved global and project entries
- **WHEN** the file contains failures for global, A and B with A active
- **THEN** each of the three scopes gets a separate pass showing only its own entries

#### Scenario: Identical lessons have different recall histories
- **WHEN** the same lesson exists globally and in a project but only the project copy was recalled
- **THEN** only the project request shows that recall history

#### Scenario: Separate passes without subprocess fallback
- **WHEN** `subprocessFallback` is `false`, two projects have failures, neither is active and both fit the budget
- **THEN** each gets its own in-process pass and no child starts

### Requirement: Retries respect failure scope
A source not found in the requested scope SHALL allow the normal fallback-model retry. All retries SHALL stay within that scope and its time allowance. Scoped failure consolidation MUST NOT fall back to an unscoped subprocess. This overrides normal subprocess fallback for these requests only.

#### Scenario: A missing source permits a scoped retry
- **WHEN** an edit for A names a source absent from A and a fallback model and time remain
- **THEN** the rejected plan writes nothing and the next model can submit a valid plan for A alone

#### Scenario: Provider failure cannot widen a request
- **WHEN** the primary provider and an eligible fallback model both fail on global failures
- **THEN** both attempts see only global failures and no whole-file child starts

### Requirement: One deadline for the failure target
Direct failure consolidation SHALL share one `consolidationTimeoutMs` budget, largest scope first by encoded size. Before each pass it SHALL divide remaining milliseconds by pending scopes including the current one, rounding down with a 10000 ms minimum. Below 10000 ms remaining it SHALL mark pending scopes not attempted. Retries share the pass deadline. Expiry or cancellation MUST NOT publish late responses.

#### Scenario: A slow scope cannot consume the next scope's share
- **WHEN** three scopes have 90000 ms remaining and the largest does not respond within 30000 ms
- **THEN** its pass times out and the next two share the remaining 60000 ms

#### Scenario: Only the largest scopes fit
- **WHEN** three scopes have 25000 ms remaining and the two largest each use 10000 ms
- **THEN** the smallest is reported as not attempted and receives no request

#### Scenario: Retries consume remaining time
- **WHEN** a scope needs a retry after earlier requests have consumed part of the target budget
- **THEN** neither the retry nor a later scope receives a fresh target timeout

#### Scenario: Deadline expires mid-pass
- **WHEN** one scope has committed, another is awaiting a response and a third has not started at expiry
- **THEN** the first commit remains, the second is reported as timed out even if it later answers, and the third is reported as not attempted

#### Scenario: Cancellation during a request
- **WHEN** the caller cancels an outstanding request before publication
- **THEN** no later scope starts, the outstanding response cannot be applied and earlier commits remain intact

### Requirement: Failure consolidation reports independent outcomes
Direct failure consolidation SHALL treat a valid empty operation list as unchanged, without writing, retrying or reporting an error. This overrides the normal zero-operation fallback and failure rules. It SHALL continue after a scope failure while time permits. If any scopes fail or cannot start, it SHALL name them with reasons but no entry text and report partial success if any scope committed, failure otherwise.

#### Scenario: Nothing needs changing
- **WHEN** every non-empty scope returns a valid empty operation list
- **THEN** the command reports nothing needed changing without an error or claim of space freed

#### Scenario: A short lesson needs no edit
- **WHEN** one scope shrinks and the only other scope returns no operations
- **THEN** the result reports success without a partial warning

#### Scenario: One scope fails between two successes
- **WHEN** global commits, A fails validation and B commits
- **THEN** the command reports partial success naming A and its reason, both successful edits survive reload and A is unchanged

#### Scenario: Silence is not a no-op
- **WHEN** the only scope receives no usable response from any eligible model
- **THEN** the result reports a failed scope, not an unchanged one
