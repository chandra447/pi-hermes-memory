## ADDED Requirements

### Requirement: Consolidation on hosts without child-process support
Outside policy-only overflow sweeps, on a host that cannot start a memory child process, automatic and manual consolidation SHALL run one in-process completion with the session's model while holding the consolidation lock, SHALL succeed only when an operation was applied, and SHALL NOT attempt a child process. A host that is a compiled single-file program, or a Windows host with no resolvable Pi CLI, cannot start one.

#### Scenario: Automatic consolidation runs in-process
- **WHEN** a cap-enforced add overflows on a host that cannot start a child process
- **THEN** consolidation runs in-process with the session's model and no child process is started

#### Scenario: Unsuccessful completion reports its reason
- **WHEN** the in-process completion reports a failure or applies no operation on such a host
- **THEN** consolidation returns `consolidated: false` with `In-process consolidation freed no space: <reason>`
- **AND** no child process is started

#### Scenario: Empty or thrown completion
- **WHEN** the in-process completion is an empty response or throws on such a host
- **THEN** an empty response returns `consolidated: false` with an error that the model returned an empty completion
- **AND** a thrown error returns `consolidated: false` with `Consolidation failed: <message>`, or `deferred: true` when the session context is stale
- **AND** no child process is started

#### Scenario: Concurrent consolidations of one target
- **WHEN** a second consolidation of the same target starts while the first is in progress on such a host
- **THEN** it waits for the consolidation lock and makes no model request if the first freed space

#### Scenario: Subprocess transport is configured
- **WHEN** `reviewTransport` is `subprocess` on such a host
- **THEN** consolidation returns `consolidated: false` with an error that says to set `reviewTransport` to `direct`

## MODIFIED Requirements

### Requirement: Direct-transport consolidation
Outside policy-only overflow sweeps, on a host that can start a child process, the extension SHALL use in-process direct consolidation when a direct context is supplied and transport is `direct`, requiring a positive applied operation count for success, and SHALL fall back to the subprocess path unless the direct completion is an empty response.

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
- **WHEN** automatic cap-enforced consolidation runs on a host that can start a child process, even with transport configured as `direct`
- **THEN** no direct context is supplied and the subprocess path is used
- **AND** on such a host only `/memory-consolidate` supplies a direct context
