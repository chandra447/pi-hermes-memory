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
Direct failure consolidation SHALL process global failures and each project's failures separately, one non-empty scope at a time, even without an active project. Each request SHALL contain only that scope's entries and recall signals, with content checks and prompt fencing preserved. This takes precedence over whole-store presentation and single-shot manual consolidation for direct failures only.

#### Scenario: Interleaved global and project entries
- **WHEN** the file contains failures for global, A and B with A active
- **THEN** each of the three scopes gets a separate pass showing only its own entries

#### Scenario: Identical lessons have different recall histories
- **WHEN** the same lesson exists globally and in a project but only the project copy was recalled
- **THEN** only the project request shows that recall history

#### Scenario: No project is active
- **WHEN** two projects have failures but there is no active project or global entry
- **THEN** both projects receive separate passes without a global request

### Requirement: Retries respect failure scope
A mixed or out-of-scope plan SHALL be rejected atomically and end that scope without retry. Other eligible retries SHALL stay in the same scope. A scoped failure request MUST NOT fall back to an unscoped subprocess. This overrides normal direct fallback only for scoped failure consolidation.

#### Scenario: A scope violation is terminal for that scope
- **WHEN** a request for A tries to remove an entry belonging only to B and a fallback model is available
- **THEN** A receives a scope error without a retry and B remains eligible for its own request

#### Scenario: Provider failure cannot widen a request
- **WHEN** the primary provider and an eligible fallback model both fail on global failures
- **THEN** both attempts see only global failures and no whole-file child starts

### Requirement: One deadline for the failure target
All direct failure scopes and their retries SHALL share one `consolidationTimeoutMs` budget. On expiry or cancellation, consolidation SHALL NOT start new work or publish late responses. A write already in progress SHALL be reported according to its verified outcome.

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
The failure target SHALL continue after a scope-local failure while time permits. It SHALL report full success when all non-empty scopes shrink, partial success when only some shrink, and failure when none shrink. It SHALL identify failed and unattempted scopes separately with reasons but no entry text. An empty target keeps its existing skip behavior.

#### Scenario: One scope fails between two successes
- **WHEN** global commits, A fails validation and B commits
- **THEN** the command reports partial success naming A and its reason, both successful edits survive reload and A is unchanged

#### Scenario: No scope shrinks
- **WHEN** one scope proposes no edits and the other fails
- **THEN** the result reports failure and identifies both the no-progress scope and the failed scope
