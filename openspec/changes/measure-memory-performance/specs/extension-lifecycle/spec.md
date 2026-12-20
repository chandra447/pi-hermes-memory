## ADDED Requirements

### Requirement: Storage benchmark command and isolation
The repository SHALL provide a development-only storage benchmark runnable from a checkout with Node and tsx. It SHALL default to a quick profile for routine and CI runs, support an opt-in full profile with larger fixtures, and support a plan mode that reports fixture counts without running. It SHALL use only a disposable OS temp directory as its agent root, leave the real agent root untouched, and remove the disposable directory on success and failure exits.

#### Scenario: Default quick profile runs isolated
- **WHEN** the benchmark runs with no arguments
- **THEN** it uses the quick profile, exits 0, prints one JSON object, and leaves no disposable temp directory behind

#### Scenario: Full profile plan uses larger fixtures
- **WHEN** the benchmark runs in plan mode with the full profile option
- **THEN** its planned fixture and operation counts are larger than the quick profile and its output identifies the full profile

#### Scenario: Invalid options fail before fixture creation
- **WHEN** an unknown profile, unknown option, or malformed budget file is supplied
- **THEN** the benchmark exits 2, prints a JSON failure, and creates no temp fixture directory

### Requirement: Storage benchmark metrics and content safety
The benchmark SHALL measure memory read, write and search, session search, concurrent writers, session ingestion, storage shutdown, recoverable and unrecoverable corruption recovery, contention event-loop delay, live indexing elapsed time and event-loop max gap under an external writer lock, and RSS. Output SHALL report counts, durations, throughput or latency percentiles, and byte sizes only, never stored memory or session content; existing timing diagnostics SHALL stay label-only.

#### Scenario: Quick profile reports every storage surface
- **WHEN** the quick profile completes
- **THEN** its metrics include write, read, memory search, session search, concurrent writers, session ingestion, shutdown, live indexing elapsed time and event-loop max gap, both recovery strategies, contention event-loop delay with percentiles, and RSS baseline, peak and delta

#### Scenario: Stored content never appears in output
- **WHEN** fixtures embed a unique content sentinel in every stored memory and message
- **THEN** stdout and stderr contain neither stored memory text nor session message text, and no sentinel appears

#### Scenario: Existing timing diagnostics stay label-only
- **WHEN** the benchmark runs with PI_TIMING enabled
- **THEN** stderr contains existing lifecycle timing lines for storage open and checkpoint, no fixture content appears, and stdout remains one parseable JSON object

### Requirement: Storage benchmark correctness checks
A benchmark run SHALL verify row and message counts, search hits, idempotent session re-ingestion, concurrent writes with zero busy failures, WAL truncation and reopened counts, recovery strategies and recovered rows, contended write, default live indexing under an external writer lock with expected messages, zero errors and finite elapsed and max-gap values, and finite non-negative latency, delay and RSS values. Durations SHALL be reported, not compared; any failed check SHALL fail the run.

#### Scenario: Write, read, and search counts are checked
- **WHEN** memory writes, reads and searches complete
- **THEN** stored row count, read result count, search hit count and latency samples match the fixture expectations

#### Scenario: Concurrent writers finish without busy failures
- **WHEN** multiple writer child processes write to one database
- **THEN** every expected write is stored, all children succeed, and reported busy failures are zero

#### Scenario: Session ingestion is idempotent on second pass
- **WHEN** synthetic session files are indexed twice
- **THEN** the first pass stores the expected message count and the second pass skips every unchanged file without adding messages

#### Scenario: Shutdown truncates WAL and reopens intact
- **WHEN** a database with uncheckpointed writes closes and reopens
- **THEN** the recorded WAL size before close is non-zero, after close is zero, and reopened row counts match

#### Scenario: Recovery reports strategies and recovered rows
- **WHEN** a recoverable corrupt index page and an unrecoverable database file are opened
- **THEN** recovery reports rebuilt and recreated-empty strategies with expected recovered row counts and quarantined backups

#### Scenario: Contention write succeeds and delay is reported
- **WHEN** a child holds a short immediate write transaction while the parent writes
- **THEN** the parent write waits and succeeds, and event-loop delay reports finite non-negative baseline and contended percentiles without a delta threshold

#### Scenario: Live indexing completes during an external writer hold
- **WHEN** a short external writer hold is active while the default live session index scheduler is used and awaited
- **THEN** live indexing completes, stores the expected messages, reports zero errors, and reports elapsed time and maximum event-loop gap separately

#### Scenario: RSS and latency samples are reported
- **WHEN** all phases complete
- **THEN** RSS baseline, peak and delta are finite non-negative bytes and every latency percentile is finite and non-negative

### Requirement: Storage benchmark guardrails and failure reporting
The benchmark SHALL print one JSON object to stdout and exit 0 only when all correctness checks and configured budgets pass. An optional budget file SHALL map dot paths under metrics to non-negative finite maximum values, and any observed value above its maximum SHALL fail the run naming the metric, budget and observed value. Any usage, setup, check, budget or cleanup failure SHALL exit 2 with a JSON failure and SHALL still remove any temp root it created.

#### Scenario: Budget breach fails with details
- **WHEN** a budget gives a maximum below the observed metric value
- **THEN** the benchmark exits 2, outputs a budget failure naming the metric, budget and observed value, and removes the temp root

#### Scenario: Unknown budget metric fails
- **WHEN** a budget file maps a metric path that does not exist in the output
- **THEN** the benchmark exits 2, outputs a budget failure naming that path, and removes the temp root

#### Scenario: Passing run exits zero
- **WHEN** every correctness check and configured budget passes
- **THEN** the benchmark exits 0 and prints one JSON object with ok true and no failures
