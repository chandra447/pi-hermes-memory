## MODIFIED Requirements

### Requirement: Shared first-use initialization
The first memory-dependent tool or command in lazy mode SHALL initialize memory once, load global and project stores, and schedule history backfill without waiting for it; concurrent callers SHALL share initialization, failures SHALL be retried, and a failed project bind SHALL be cleared for retry or project switching.

#### Scenario: Concurrent search and write share one load
- **WHEN** two `memory_search` calls and one project-targeted `memory_add` call run concurrently as the first operations in a lazy session
- **THEN** the global and project stores are each loaded once, the initial search reports the entries from both scopes, the add succeeds, and a later search reflects the new entry without another load

#### Scenario: Transient load failure retries
- **WHEN** the first lazy memory load fails with a read error
- **THEN** the first operation rejects with that error and the next operation retries and succeeds

#### Scenario: Project bind failure clears and rebinds
- **WHEN** a lazy project load fails, the working directory then changes to a non-project directory, and later changes back to the project
- **THEN** the non-project search succeeds without project memory, a project-targeted add reports project memory unavailable, and switching back reloads the project store

### Requirement: Lazy session-history and shutdown behavior
In lazy mode live session indexing SHALL be skipped until memory initialization is ready and JSONL SHALL remain the history source. The first legacy `session_search` SHALL search committed history without waiting for backfill, anchor search SHALL read JSONL without the database, and shutdown SHALL index an activated session and close storage after bounded waits while leaving an unused session database-free.

#### Scenario: First SQLite search backfills history
- **WHEN** JSONL session history exists and a lazy session runs its first legacy `session_search`
- **THEN** the search can return before indexing finishes with an incomplete coverage notice

#### Scenario: Large scheduled batch completes before search
- **WHEN** all forty scheduled sessions finish indexing before the first lazy query reads committed rows
- **THEN** the query can find matches across all forty sessions without an incomplete coverage notice

#### Scenario: Large scheduled batch continues after search
- **WHEN** forty multi-message history files exist and a lazy session runs its first legacy `session_search`
- **THEN** a blocked backfill does not hold the search open and all forty sessions and their one thousand messages become searchable after completion

#### Scenario: Anchor search does not touch the database
- **WHEN** `sessionSearch.variant` is `anchors` and a lazy session runs `session_search` with a Markdown request
- **THEN** matching anchors are returned and `sessions.db` is not created

#### Scenario: Cold lazy shutdown leaves JSONL untouched
- **WHEN** a lazy session starts and shuts down without any memory operation
- **THEN** the session JSONL file remains unchanged and `sessions.db` is not created

#### Scenario: Activated shutdown indexes and closes after bounded waits
- **WHEN** a lazy session has initialized and receives `session_shutdown`
- **THEN** the current session file is indexed, scheduled backfill and live indexing are each waited for up to 5 seconds, and the database closes afterward; a lazy shutdown before initialization closes without indexing the session file
