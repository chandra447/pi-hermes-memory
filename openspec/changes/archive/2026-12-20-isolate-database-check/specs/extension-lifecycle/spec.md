## ADDED Requirements

### Requirement: Database integrity scan worker lifecycle
A database integrity scan worker SHALL be created only after the first file-backed database open and only while `quickCheckOnOpen` is enabled for that open; extension load and lazy startup SHALL create no worker. Close and session shutdown SHALL terminate active scan workers and SHALL not leave a worker keeping the process alive.

#### Scenario: Lazy startup opens no database or scan worker
- **WHEN** the extension loads and a session starts in lazy mode without database access
- **THEN** no database file opens and no scan worker is created until the first guarded database call

#### Scenario: Shutdown stops a running integrity scan
- **WHEN** a session shuts down while the startup scan is running
- **THEN** shutdown closes the database without a closed-database error and terminates the scan worker

#### Scenario: Closed database does not hold the process open
- **WHEN** a process opens a database, calls close while a scan is pending, and has no other work
- **THEN** the process exits promptly without waiting for the scan to finish
