## ADDED Requirements

### Requirement: SQLite sync level
Opening `sessions.db` or a lock database for normal reads and writes SHALL explicitly set the connection's `synchronous` level to NORMAL (1) when write-ahead logging is active, with the same result on Node and Bun. A connection whose storage cannot use write-ahead logging SHALL stay at FULL (2).

#### Scenario: Session database uses NORMAL
- **WHEN** `sessions.db` is open for normal use
- **THEN** `journal_mode` is `wal` and `synchronous` is 1 on that connection

#### Scenario: Lock database uses NORMAL
- **WHEN** a process takes a lease in a lock database
- **THEN** `journal_mode` is `wal` and `synchronous` is 1 on the connection that holds the lease

#### Scenario: Sync level is restored after corruption recovery
- **WHEN** corruption recovery rebuilds `sessions.db` and the database is opened again
- **THEN** `synchronous` is 1 on the new connection

#### Scenario: Storage without write-ahead logging stays at FULL
- **WHEN** a request for write-ahead logging leaves the connection in another journal mode
- **THEN** the connection does not lower its sync level to NORMAL

### Requirement: SQLite commit durability
A committed SQLite write SHALL survive a crash of the Pi process. After a power cut or operating system crash, the most recent commits MAY be missing. The database SHALL then open at the state of an earlier commit, without a partial transaction or corruption, provided the storage honors flush requests.

#### Scenario: Killed process loses no commit
- **WHEN** a process commits a write and is killed before it closes the database
- **THEN** the next open finds the committed write

#### Scenario: Lost log tail rolls back to an earlier commit
- **WHEN** the end of the write-ahead log is missing at the next open
- **THEN** the database contains every commit up to one point and none after it, and `quick_check` returns `ok`

### Requirement: Memory mirror recovery after lost commits
When SQLite has lost commits that the Markdown files already reflect, startup sync SHALL make the mirror match Markdown for the global files and the current project. Another project SHALL be repaired when Pi next starts in it, when a memory tool next writes to it, or when `/memory-sync-markdown` runs.

#### Scenario: Lost additions and deletions are repaired
- **WHEN** Markdown contains an added memory and omits a deleted one, SQLite has lost both changes, and startup sync covers their scope
- **THEN** search finds the added memory and does not find the deleted one

#### Scenario: Another project stays outdated until its next repair (known limitation)
- **WHEN** SQLite has lost an addition and a deletion in one project and Pi starts in a different project
- **THEN** search can miss the added memory and return the deleted one until Pi starts in that project, a memory tool writes to it, or `/memory-sync-markdown` runs

#### Scenario: Lost recall counts are not rebuilt (known limitation)
- **WHEN** SQLite has lost recent updates to `hit_count` and `last_hit_at`
- **THEN** startup sync leaves the older values in place

### Requirement: Session history recovery after lost commits
When SQLite has lost commits for indexed sessions, the next incremental history import SHALL index those sessions again from their JSONL files, subject to the configured retention and exclusions.

#### Scenario: Lost session import is repeated
- **WHEN** SQLite has lost the commit that indexed a session and its JSONL file still exists
- **THEN** the next incremental import indexes the session again and its messages are searchable
