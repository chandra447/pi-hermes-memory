## ADDED Requirements

### Requirement: Maintenance status
/memory-maintenance with no argument or status SHALL report local automatic history and consolidation phases, counts, partial coverage and sanitized pause or failure reasons without raw memory, prompts, paths or credentials.

#### Scenario: Cold inspection
- **WHEN** status runs before lazy initialization
- **THEN** it reports inactive work without opening storage

#### Scenario: Provider error privacy
- **WHEN** a provider error includes a secret and prompt text
- **THEN** status shows only a reason category and safe counters

### Requirement: Session-local maintenance controls
/memory-maintenance pause and resume SHALL be idempotent for automatic work in this session only. Pause SHALL stop new batches and preserve committed progress without disabling live indexing or explicit commands. Resume SHALL obey existing eligibility, leases and budgets. Unknown arguments SHALL show usage without changing state.

#### Scenario: Pause twice
- **WHEN** pause is requested twice during an automatic batch
- **THEN** no further automatic batch starts and live indexing still works

#### Scenario: Resume twice
- **WHEN** a paused session receives two resume requests
- **THEN** at most one eligible job starts per resource

#### Scenario: Unknown action
- **WHEN** an unrecognized action is supplied
- **THEN** usage appears and running work continues

### Requirement: Cross-session maintenance visibility
After activation, /memory-maintenance SHALL distinguish local work from work owned by another session for the same index or memory target. It SHALL report only current safe progress, never present an expired owner as running, and keep pause and resume local.

#### Scenario: Observer pauses locally
- **WHEN** another Pi process is indexing the same history and the observer requests pause
- **THEN** status distinguishes the local pause from remote progress and the other process continues

#### Scenario: Stale progress during takeover
- **WHEN** the old owner's lease expires and a new owner publishes counts
- **THEN** the obsolete counts stop appearing as active and only the new generation supplies progress
