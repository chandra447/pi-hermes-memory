## ADDED Requirements

### Requirement: Retryable typed Markdown sync failures
Markdown synchronization SHALL reconcile each file and scope independently, retry a failed read or reconciliation at most once, and record an unrecovered failure with `scope`, `target`, `project`, `file`, `code`, `retryable`, `attempts`, and `message`. A failed scope SHALL keep prior SQLite rows and fingerprint, other scopes SHALL continue, and a later sync SHALL retry the failed scope without duplicates or manual cleanup.

#### Scenario: Transient scope failure recovers within one retry
- **WHEN** a scope's first read or reconciliation fails once and its second attempt succeeds
- **THEN** the sync records no failure for that scope, reports the successful import, and writes its fingerprint

#### Scenario: Persistent scope failure stops after one retry and a later sync repairs it
- **WHEN** a scope's read or reconciliation fails on both attempts while another scope succeeds
- **THEN** the result contains one failure with retryable true and attempts 2, the failed scope keeps its prior rows and fingerprint, the other scope imports, and a later sync with the failure removed imports the failed scope once without duplicates

#### Scenario: Unreadable scope does not abort other scopes
- **WHEN** one Markdown memory path cannot be read and another project scope is valid
- **THEN** the readable scope is reconciled, the unreadable scope records a retryable read failure, and replacing the path and rerunning sync imports it

#### Scenario: Lock failure is reported once as retryable
- **WHEN** acquiring a scope's Markdown mutation lock fails
- **THEN** the scope records one retryable failure with attempts 1 without a second lock wait, other scopes continue, and the existing warning text is preserved

### Requirement: Startup sync failure propagates for retry
When startup migration-and-sync encounters any scope failure, it SHALL reject with a typed retryable error carrying the failures after migration succeeds, so lazy initialization retries later; scopes that succeeded SHALL remain committed and eager startup SHALL still keep the failure non-fatal.

#### Scenario: Startup sync failure rejects for lazy retry
- **WHEN** startup synchronization has a failed scope
- **THEN** the startup call rejects with `Markdown sync failed: `, `retryable: true` and the typed failures, and a later retry after the file is readable succeeds
