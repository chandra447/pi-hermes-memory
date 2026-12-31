## ADDED Requirements

### Requirement: Consolidation without subprocess fallback
Outside policy-only overflow sweeps, when `subprocessFallback` is `false` and the transport is `direct`, automatic and manual consolidation SHALL take the in-process route of a host without child-process support: one in-process completion under the consolidation lock, the latest session context for automatic consolidation, and no child process. With no session context yet, consolidation SHALL report that no session model is available.

#### Scenario: Automatic consolidation runs in-process
- **WHEN** `subprocessFallback` is `false` and a cap-enforced add overflows after a session has started
- **THEN** consolidation runs in-process with that session's context and no child process is started

#### Scenario: Unsuccessful completion starts no child
- **WHEN** `subprocessFallback` is `false` and the in-process completion applies no operation
- **THEN** consolidation returns `consolidated: false` with `In-process consolidation freed no space: <reason>` and no child process is started

#### Scenario: No session yet
- **WHEN** `subprocessFallback` is `false` and a cap-enforced add overflows before any session has started
- **THEN** consolidation returns `consolidated: false` with an error that no session model is available and that `subprocessFallback` is off

#### Scenario: Forced subprocess transport is unaffected
- **WHEN** `subprocessFallback` is `false` and `reviewTransport` is `subprocess`
- **THEN** consolidation runs in a child process as before

### Requirement: Sweep proposals without subprocess fallback
When `subprocessFallback` is `false` and the transport is `direct`, a policy-only overflow sweep proposal without a session context SHALL start no isolated child and SHALL end as a retryable failure that says no session model is available.

#### Scenario: Sweep before any session
- **WHEN** `subprocessFallback` is `false` and a sweep requests a proposal with no session context
- **THEN** no isolated child starts and the proposal fails as retryable with a message that no session model is available
