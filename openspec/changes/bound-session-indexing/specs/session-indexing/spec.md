## ADDED Requirements

### Requirement: Session file three-way classification
File discovery SHALL classify each JSONL candidate as a session file, non-session artifact, or damaged. Empty, blank, or non-session-first-line files are artifacts. A session-typed first line with truthy id, cwd, and timestamp is a session. An unparseable first line, a header fragment with no newline in the 4 KiB sniff window, or a session-typed object missing those fields is damaged.

#### Scenario: Damaged first line is recovered by parser
- **WHEN** a session file's first line is complete invalid JSON followed by a newline and later lines contain a valid session header and message
- **THEN** discovery classifies the file as damaged, indexing processes it, and the session and message are indexed

#### Scenario: Oversized header fragment reaches parser
- **WHEN** the first line exceeds the 4 KiB sniff window with no newline and later lines complete a valid session header and message
- **THEN** the file is classified damaged and parsing recovers the session and message

#### Scenario: Session-typed header missing fields is parsed
- **WHEN** the first line parses as a session-typed object missing id, cwd, or timestamp
- **THEN** the file is classified damaged, a later valid session header is indexed, and with no valid header later processing reports a parse error instead of skipping the file as an artifact

#### Scenario: Blank and non-session first-line files stay artifacts
- **WHEN** a candidate is empty, contains only blank lines, parses to a non-object JSON value, or parses to an object whose type is not session
- **THEN** it is classified as a non-session artifact, skipped silently as non-session, records no parse failure, and never demands a backfill

### Requirement: Unchanged damaged files do not loop backfill
The extension SHALL record a failed parse only when a damaged candidate reaches clean end of file with no session, keyed to path, size, and truncated modification time. Operational I/O, abort, busy, or closed errors SHALL NOT record failures or discard existing rows. Unchanged failures SHALL NOT request backfill, consume an incremental slot, or be re-parsed incrementally; size or modification-time changes retry, success clears the record, and full manual import retries damaged candidates.

#### Scenario: Unchanged damaged file stops demanding backfill
- **WHEN** a damaged file cleanly parses to no session and records the parse error
- **THEN** a later preflight with a fresh timestamp returns false, the next incremental pass reports zero processed and zero errors, and the file does not consume the startup file cap

#### Scenario: Changed damaged file retries and clears failure
- **WHEN** a recorded damaged file changes size or modification time and now parses to a valid session
- **THEN** the preflight returns true, incremental indexing indexes the session, clears the failure record, and a subsequent preflight returns false

#### Scenario: Changed damaged file that still fails retries once
- **WHEN** a recorded damaged file changes but still yields no session
- **THEN** incremental indexing retries it once, reports the error, updates the failure record, and an unchanged next pass skips it again

#### Scenario: Operational errors never record failures or discard rows
- **WHEN** parsing or writing a damaged or indexed file hits an I/O, abort, busy, or closed-database error
- **THEN** no failure record is written or overwritten and previously indexed session rows and checkpoints remain untouched

#### Scenario: Manual import reports clean parse failures
- **WHEN** full manual import runs on a damaged file that cleanly yields no session
- **THEN** it processes the file and reports Failed to parse, and after repair another manual import indexes the session and clears the failure record

### Requirement: Bounded streaming JSONL parsing
Session parsing SHALL read JSONL through bounded chunks using a maintained parser without buffering a whole file or oversized record, decode split multibyte UTF-8, skip malformed completed lines and ignored block types, omit thinking, tool-use arguments, and tool output, retain both ends of oversized message content, retry partial trailing records, and preserve custom user-message projection identically for disk and live snapshots.

#### Scenario: Giant record stays bounded and preserves adjacent text
- **WHEN** a session contains a multi-megabyte media record, adjacent text, and another message and is parsed asynchronously under a constrained heap
- **THEN** searchable text is indexed within content limits without exhausting heap and the scan lets timers run

#### Scenario: Split multibyte content decodes cleanly
- **WHEN** multibyte message text crosses a read chunk boundary
- **THEN** indexed text contains no replacement character and retains leading and trailing ends within the limit

#### Scenario: Partial trailing record waits for completion
- **WHEN** a session file ends partway through a record
- **THEN** no message or checkpoint is recorded for incomplete bytes, appending the remainder indexes the message once, and an unchanged next pass adds nothing

#### Scenario: Malformed completed line is skipped
- **WHEN** a complete invalid JSON line sits between valid records
- **THEN** parsing succeeds and indexes the valid records without error

#### Scenario: Ignored blocks and tool payloads are omitted
- **WHEN** an assistant message contains thinking, huge tool-use arguments, embedded tool result output, and text
- **THEN** only text and tool-call names are retained and ignored payloads are not indexed or searched

#### Scenario: Custom projection matches disk and snapshot
- **WHEN** a session contains a configured custom user message, an unconfigured custom message, image data, and private fields
- **THEN** streaming disk parsing and live snapshot parsing produce the same projected messages and private metadata or image payload is not searchable

#### Scenario: Pre-header messages restart with bounded pending memory
- **WHEN** more than one batch of messages precedes a valid session header
- **THEN** pending memory stays bounded, parsing restarts after finding the header, and all messages are indexed

#### Scenario: Scan retries and errors release descriptors
- **WHEN** parsing or staging fails or aborts before completion
- **THEN** parser construction and generator cleanup close the session file descriptor

### Requirement: Parser fidelity and identity safety
Session parsing SHALL preserve whitespace in native string message content while array text blocks trim, match configured custom types exactly including types over 4096 characters without prefix aliasing, and reject records whose bounded identity scalar overflows rather than indexing truncated aliases.

#### Scenario: Native string whitespace is preserved
- **WHEN** a message's content is a string with leading indentation and internal newlines
- **THEN** parsed and stored content equals the original string, while array text blocks still join and trim

#### Scenario: Long configured custom types match exactly
- **WHEN** a configured custom type exceeds 4096 characters and entries use the exact type and a truncated prefix
- **THEN** only the exact entry is projected and indexed

#### Scenario: Distinct long identity values do not alias
- **WHEN** two messages have ids longer than 4096 characters sharing a long prefix and differing at the end
- **THEN** both messages are indexed separately under their full distinct ids

### Requirement: Incremental per-file checkpoints
The extension SHALL persist per-file progress only after publication, at a complete-record boundary, keyed to file identity, size, mtime/ctime, projection configuration, truncated header, and bounded prefix samples. When they match, a later pass SHALL read only bytes after the checkpoint. Config projection changes, truncation, replacement, detected mutation, missing indexed session, or mismatched samples SHALL invalidate progress and rebuild.

#### Scenario: Small append reads only new tail
- **WHEN** a large session file is indexed and a small message is appended
- **THEN** the next pass reads only bounded samples and appended bytes below the small-append budget, indexes only the new message, and a third pass adds nothing

#### Scenario: Concurrent append keeps complete prefix progress
- **WHEN** new bytes are appended while an asynchronous scan is running
- **THEN** the published checkpoint ends at the original complete-record boundary, never marks unscanned tail indexed, and the next pass reads only tail to index the appended message once without duplicates

#### Scenario: Config change invalidates checkpoint and reprojects
- **WHEN** the configured custom user message type list changes between passes
- **THEN** the stored checkpoint is rejected, the file is rescanned, previously disabled custom messages are removed, newly enabled ones are added, and ordinary messages stay indexed

#### Scenario: Same-size in-place edit with restored modification time invalidates
- **WHEN** a valid JSON byte in the processed prefix changes in place while size, modification time, inode, and head/tail samples are preserved
- **THEN** changed ctime or midpoint samples invalidate checkpoint and stale rows, and the changed content is indexed

#### Scenario: Truncation or replacement rebuilds rows
- **WHEN** a session file is truncated or atomically replaced with different session content
- **THEN** stale message rows are removed, new session and messages are indexed, and checkpoint reflects the new file

#### Scenario: Interrupted staged batches replay without duplicates or partial rows
- **WHEN** indexing fails after one batch is staged but before publication
- **THEN** staged rows are not searchable, pre-existing rows and checkpoints stay unchanged, and the next pass completes without duplicates

#### Scenario: Edit outside metadata and sampled windows needs full import (known limitation)
- **WHEN** an in-place valid edit preserves size, mtime, ctime, identity, and all sampled head, midpoint, and tail windows
- **THEN** incremental indexing may retain old rows, while manual full import forces a reparse and replaces them with edited content

### Requirement: Atomic staged publication
Indexing writes SHALL be staged in a per-attempt temporary table and published atomically per session in one validated transaction without holding a database lock across an await. Publication SHALL revalidate the file prefix on every busy retry, scope message updates to the row's session so reused ids never move across sessions, and leave pre-existing rows and checkpoints unchanged on failure or abort.

#### Scenario: Staged rows are invisible until commitment
- **WHEN** indexing stages one or more batches and then publication fails before commit
- **THEN** no staged message or session row is searchable, pre-existing rows and checkpoints remain unchanged, and staging state is dropped

#### Scenario: Publication retry revalidates the prefix
- **WHEN** publication hits a busy retry and the file changes before the retry runs
- **THEN** the retry detects the change, discards stale staged rows, and a later pass indexes the current content

#### Scenario: Publication transaction failure rolls back cleanly
- **WHEN** the final publication transaction fails after staging
- **THEN** all inserted and updated message and session rows and checkpoint metadata roll back, and a retry indexes the session cleanly

#### Scenario: Reused message id stays in its owning session
- **WHEN** two session files contain the same message id with different content
- **THEN** publication neither moves the row across sessions nor rewrites the first session's content

#### Scenario: Aborted or failed scans close descriptors
- **WHEN** an async scan aborts mid-read or a sync batch write throws mid-scan
- **THEN** all opened file descriptors are closed and temporary staging state is removed

### Requirement: Bounded batch writes and asynchronous yielding
Session indexing SHALL stage batches of at most 64 messages or 512 KiB of extracted message text, reacquire the database handle for each batch, and asynchronous scans SHALL yield to the event loop at least every 8 ms of work and between read chunks and batches. Existing synchronous parsing and indexing entry points SHALL remain exported and return the same indexed rows and parse results as asynchronous variants.

#### Scenario: Large async scan lets timers run
- **WHEN** a multi-megabyte session is scanned through the asynchronous path while an interval timer runs
- **THEN** the timer fires during the scan and final indexed rows match the session

#### Scenario: Write batches split long sessions
- **WHEN** a session contains more than 64 messages or more than 512 KiB of extracted text
- **THEN** it is staged in multiple bounded batches and published atomically with correct final session and message counts

#### Scenario: Sync and async entry points agree
- **WHEN** the same session fixtures with custom messages and tool calls are indexed through synchronous and asynchronous entry points in separate databases
- **THEN** parsed sessions, stored rows, and counts are identical and synchronous exports keep existing return shapes

### Requirement: Bounded write contention and retries
Session-indexing database writes SHALL use a scoped lock wait of at most 25 ms per attempt and restore the connection's default busy timeout afterward. Busy or locked errors SHALL be classified separately from corruption and closure and retried on a bounded deferred schedule for asynchronous indexing without blocking the event loop; they SHALL NOT trigger corruption recovery, discard rows, record failures, or reuse stale handles. Exhausted retries SHALL keep existing error and warning text.

#### Scenario: Held write lock does not block event loop
- **WHEN** another connection holds the sessions database write lock and live indexing is scheduled
- **THEN** an event-loop timer fires during the wait, each attempt waits at most 25 ms, default busy timeout is restored afterward, no corruption recovery runs, and the call settles well before five seconds

#### Scenario: Deferred retry indexes after lock release
- **WHEN** the write lock is released before the bounded retry schedule is exhausted
- **THEN** the session message is indexed once, no warning is emitted, and pre-existing rows stay intact

#### Scenario: Exhausted busy retries warn once without discarding rows
- **WHEN** the write lock remains held past the bounded retry schedule
- **THEN** at most five attempts and two seconds of cumulative delay occur, exactly one existing warning reports the locked database, recovery does not run, existing rows and checkpoint remain intact, and scheduling state resets

#### Scenario: Busy writes bypass recovery and use fresh handle
- **WHEN** a busy error, a corruption error, and a closed-database error occur on indexing writes
- **THEN** busy and closed errors never invoke corruption recovery or discard rows, corruption recovers once and retry obtains fresh database handle, and no stale handle is reused

#### Scenario: Synchronous indexing fails fast under lock
- **WHEN** a write lock is held and a synchronous indexing entry point runs
- **THEN** it follows existing locked-error path within bounded wait rather than blocking five seconds and connection default busy timeout remains intact

### Requirement: Nonblocking asynchronous live and backfill orchestration
Live and startup indexing orchestration SHALL keep scheduling nonblocking and lazy: no file or database I/O occurs on module load or unused lazy session start; events arriving during an active asynchronous pass SHALL schedule one coalesced catch-up pass before state resets; closing live indexing SHALL abort pending retries and prevent new timers; closing backfill SHALL abort an in-progress pass and refuse new passes; and shutdown waits SHALL settle within existing 5000 ms deadlines.

#### Scenario: Events during active async scan trigger catch-up
- **WHEN** an asynchronous live indexing pass is active and a new message arrives
- **THEN** scheduling returns false, at most one coalesced catch-up pass indexes the newly persisted message before state promise settles, and no message is duplicated

#### Scenario: Close aborts pending retry and timer
- **WHEN** live indexing is closed while a bounded busy retry or delayed timer is pending
- **THEN** no further attempt or timer is created, state promise settles, and intentional closed-database error emits no warning

#### Scenario: Lazy load and unused session do no index I/O
- **WHEN** extension loads and an unused lazy session starts and shuts down
- **THEN** no session file read, database open, parser load, or indexing timer occurs, and first guarded search or write initializes once

#### Scenario: Close aborts in-progress backfill
- **WHEN** backfill is in progress or scheduled when backfill closes
- **THEN** the in-progress signal aborts, no completion or failure notification is emitted, state resets, and further scheduling returns false

#### Scenario: Shutdown wait covers delay and retry
- **WHEN** live or backfill indexing is delayed or retrying during shutdown
- **THEN** each wait returns true if its promise settles before 5000 ms and false at timeout without allowing work to write after close

### Requirement: Bounded indexing metadata cleanup
The extension SHALL delete stored checkpoints for sessions removed by retention pruning and delete damaged-file failure records when a repaired file succeeds or a full-scope scan no longer discovers the file. Stored indexing metadata SHALL remain bounded to discovered files without schema migration or new public configuration.

#### Scenario: Pruning removes orphaned checkpoint
- **WHEN** a session with a stored checkpoint is removed by retention pruning
- **THEN** its progress record is deleted, schema is unchanged, and the pruned file outside retention is not reindexed

#### Scenario: Successful repair clears failure record
- **WHEN** a recorded damaged file is repaired and successfully indexed
- **THEN** its failure record is deleted and subsequent preflight and incremental passes treat it as indexed session

#### Scenario: Removed damaged file clears failure record
- **WHEN** a recorded damaged file is deleted and a full-scope preflight or scan runs
- **THEN** its failure record is deleted without errors or backfill demand

#### Scenario: Existing database opens without migration
- **WHEN** a database created before this change opens and indexes a session
- **THEN** existing rows and schema remain valid and checkpoint metadata is created lazily

### Requirement: Indexing telemetry stays content-free
The extension SHALL report indexing phases only through existing PI_TIMING phase labels and existing warning and error messages, without logging message content, file contents, headers, or new telemetry fields.

#### Scenario: Timing logs phase labels without content
- **WHEN** PI_TIMING is enabled and a session with secret text is indexed through live, backfill, manual, and shutdown paths
- **THEN** timing output contains only existing phase labels and durations with no secret text or file content

#### Scenario: Existing warning and error text is unchanged
- **WHEN** live indexing, backfill, or manual indexing fails
- **THEN** emitted warning or error keeps its existing prefix and wording
