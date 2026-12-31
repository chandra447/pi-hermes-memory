## ADDED Requirements

### Requirement: Transient maintenance progress
Only active local work SHALL occupy the maintenance footer slot. Completion, failure, deferral, cancellation and pause SHALL clear that work immediately without erasing concurrent local progress. Diagnostics SHALL remain available through /memory-maintenance. Hosts without a status line SHALL receive at most one progress notice per run.

#### Scenario: Concurrent resume without sticky diagnostics
- **WHEN** another process owns a sweep and local indexing finishes
- **THEN** neither remote contention nor a completion message remains in the footer

#### Scenario: Local failure while indexing
- **WHEN** consolidation fails while a local import is still active
- **THEN** only indexing remains in the footer and the command shows the consolidation failure

### Requirement: Maintenance command lifecycle
The extension SHALL register memory-maintenance once per extension and clear local progress displays and subscriptions on shutdown or replacement. Missing UI support SHALL NOT prevent background work.

#### Scenario: Reload while active
- **WHEN** the session is replaced during discovery
- **THEN** the old session cannot update the new status line

#### Scenario: Headless operation
- **WHEN** no status line is available
- **THEN** work continues without UI errors and command output remains available through the notification fallback
