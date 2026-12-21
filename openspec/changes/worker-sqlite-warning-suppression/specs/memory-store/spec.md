## ADDED Requirements

### Requirement: Startup scan worker load does not leak the SQLite experimental warning
When the startup scan worker loads its SQLite driver, a runtime experimental warning for that module SHALL be suppressed so it does not reach stderr, and every other warning emitted during the load SHALL pass through unchanged with the warning emitter restored afterwards. The scan result SHALL be unaffected.

#### Scenario: Scan worker load emits no SQLite experimental warning
- **WHEN** the scan worker opens a healthy database on a runtime that prints an experimental warning when the SQLite module loads
- **THEN** the worker reports its scan result and stderr contains no SQLite experimental warning

#### Scenario: Other warnings during the worker load still pass through
- **WHEN** a warning other than the SQLite experimental warning is emitted while the worker loads the SQLite module
- **THEN** that warning is emitted unchanged and the original warning emitter is restored afterwards