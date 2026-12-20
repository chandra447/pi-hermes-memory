## ADDED Requirements

### Requirement: Session-owned background work and locks
The extension SHALL cancel outstanding overflow sweeps on shutdown and release idle lock database handles when the last session using them ends. Shutdown SHALL preserve other sessions' active leases.

#### Scenario: Two sessions share a directory
- **WHEN** one session shuts down while another holds a mutation lease
- **THEN** the second session can release its lease and acquire another

#### Scenario: Shutdown during an overflow sweep
- **WHEN** a sweep is still running at shutdown
- **THEN** the extension requests cancellation and bounds its wait for cleanup
