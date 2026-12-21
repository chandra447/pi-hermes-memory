# session-indexing Specification

## Purpose
The extension discovers, parses, indexes, live-syncs, backfills, and prunes Pi session JSONL history into the session search store, with opt-in retention and a manual `/memory-index-sessions` import command.

## Requirements

### Requirement: Session JSONL parsing
The extension SHALL parse session files as UTF-8 JSONL, strip a leading UTF-8 byte-order mark, ignore blank lines, skip lines that are not valid JSON or are not relevant entry types, and return no session when the file is empty or lacks a session header entry with truthy `id`, `cwd`, and `timestamp` values.

#### Scenario: Valid session parses header and messages
- **WHEN** a JSONL file has a session header and user/assistant message entries
- **THEN** the parsed session has the header id, project equal to the final `/`-separated segment of `cwd` (or `cwd` itself when it has no `/`), `cwd`, start timestamp, null end time, and the messages in order

#### Scenario: Malformed lines are skipped
- **WHEN** a file contains an invalid JSON line between valid entries
- **THEN** parsing succeeds and indexes the valid entries

#### Scenario: Empty or headerless files yield no session
- **WHEN** a file is empty or contains only non-session entries
- **THEN** parsing yields no session

#### Scenario: BOM-prefixed session parses
- **WHEN** a session file starts with a UTF-8 BOM
- **THEN** the header is still parsed, messages are indexed, and the file is recognized as a session file

### Requirement: Message content extraction
The extension SHALL extract message text from a string content or from the text blocks of an array content, joining multiple text blocks with newline and trimming the result; it SHALL skip `thinking`, `tool_use`, and `tool_result` block content; and it SHALL skip messages lacking a string id, string timestamp, valid `user`/`assistant`/`system` role, or non-empty extracted text.

#### Scenario: Thinking blocks are excluded
- **WHEN** an assistant message contains a thinking block and a text block
- **THEN** only the text block is indexed

#### Scenario: Tool result content is excluded
- **WHEN** an assistant message contains assistant text and an embedded tool_result block with text
- **THEN** only the assistant text is indexed

#### Scenario: Empty content is skipped
- **WHEN** a message has an empty content array
- **THEN** it is not indexed

### Requirement: Assistant tool call extraction
The extension SHALL record the names of `tool_use` and `toolCall` blocks with string `name` for assistant messages only, storing them as a JSON array of tool call names.

#### Scenario: Tool call names recorded
- **WHEN** an assistant message contains `tool_use` blocks named `read` and `bash`
- **THEN** the indexed message has tool calls `['read', 'bash']`

### Requirement: Custom user message projection
The extension SHALL treat a `custom_message` entry as user input only when its custom type is listed in configured `userMessageCustomTypes`, projecting the model-visible user content; unlisted custom messages, other custom entry types, and non-user projections SHALL be excluded from indexing and searching.

#### Scenario: Configured custom type is projected identically from disk and live snapshots
- **WHEN** a session contains a normal user message, a configured custom user message with text plus image payload and private details, an unconfigured custom message, and a non-message `custom` entry
- **THEN** disk parsing and live snapshot parsing produce the same session with only the normal user message and projected custom user message
- **AND** the projected custom message role is `user` and content is its model-visible text
- **AND** searching for private metadata or image payload returns no match

#### Scenario: Upgrade preserves the default projection
- **WHEN** a database created before custom projection support is reopened with default settings
- **THEN** existing indexed messages stay valid and no backfill is required

### Requirement: Projection policy reconciliation
The extension SHALL include the configured custom user message type list in stored file projection metadata so changing the list invalidates unchanged files, removes previously indexed custom messages whose types are no longer enabled, and adds newly enabled ones.

#### Scenario: Custom type changes reconcile existing files
- **WHEN** a file is indexed, then config toggles the custom type enabled, disabled, enabled again
- **THEN** each change causes the file to be detected as needing reindex, FTS matches for the projected text appear only while enabled, and unrelated messages stay indexed

### Requirement: Session file recognition
The extension SHALL recognize a JSONL file as a Pi session only when the first line, read from a 4 KiB sniff window with a leading BOM stripped, trims to non-empty JSON object whose `type` is `session`; it SHALL reject empty files, blank-first-line files, complete unparseable first lines, and non-object or non-session first lines; it SHALL fail open (return true) when the first line has no newline inside the sniff window and cannot be parsed, and when the file cannot be read.

#### Scenario: Session header first line accepted
- **WHEN** the first line is `{"type":"session",...}` followed by messages
- **THEN** the file is recognized as a session file

#### Scenario: Extension artifacts rejected
- **WHEN** the first line is valid JSON with a different `type` such as `transcript`
- **THEN** the file is not recognized as a session file

#### Scenario: Oversized header fails open
- **WHEN** the first line exceeds the 4 KiB window so no newline is observed
- **THEN** the file is treated as a session file so the full parser can decide

#### Scenario: Empty and non-object first lines rejected
- **WHEN** the file is empty, starts with blank lines, starts with garbage text and a newline, or starts with `[1,2,3]` or `null`
- **THEN** the file is not recognized as a session file

### Requirement: Session file discovery
The extension SHALL discover `.jsonl` files directly under a sessions directory and inside first-level project subdirectories (one level deep), return only direct `.jsonl` files under an explicit project directory, return an empty list for a nonexistent directory, and optionally filter discovered files to recognized session files.

#### Scenario: All projects discovered
- **WHEN** project directories and the sessions root contain `.jsonl` files and non-jsonl files
- **THEN** all and only `.jsonl` files directly in the root and first-level project directories are discovered

#### Scenario: Explicit project directory
- **WHEN** a project directory is requested
- **THEN** only that directory's direct `.jsonl` files are returned

### Requirement: Session directory exclusions
The extension SHALL skip first-level project directories matching any exact name or `*` glob in `sessionIndexExclude` during all-project scans and SHALL NOT apply exclusions to an explicit project directory; a count helper SHALL apply the same exclusions and session-file sniffing by default.

#### Scenario: Exclusions support exact names and globs
- **WHEN** exclusions contain `drop` or `artifacts-*`
- **THEN** matching first-level directories are skipped while other projects remain

#### Scenario: Explicit project directory bypasses exclusions
- **WHEN** an explicit project directory matches an exclusion pattern
- **THEN** its direct `.jsonl` files are still returned

#### Scenario: Count applies sniffing and exclusions
- **WHEN** the sessions directory has a real session, a non-session artifact, and an excluded directory
- **THEN** counting session files returns only the real session count and honors exclusions

### Requirement: Message content truncation
The extension SHALL store at most 100 KiB of each message content; content longer than the maximum SHALL be replaced by its leading and trailing portions separated by `\n... (truncated, <originalLength> chars total)\n`, with the retained budget split as evenly as possible while keeping the result within the maximum.

#### Scenario: Oversized message retains both ends
- **WHEN** a message content longer than 100 KiB is indexed
- **THEN** stored content is at most 100 KiB, starts with the original prefix, ends with the original suffix, and contains the truncation notice with the original length

#### Scenario: Short content unchanged
- **WHEN** content is within the maximum
- **THEN** it is stored unchanged

### Requirement: Single session indexing and idempotency
The extension SHALL insert or update a session and its messages idempotently by message id, append new messages for an existing session, update the session message count, remove custom messages whose type is no longer enabled, and report `messagesIndexed` as newly inserted messages with `skipped: true` only when the session existed and nothing was added or removed; indexing SHALL recover from database corruption by retrying.

#### Scenario: Re-index unchanged session is skipped
- **WHEN** the same session is indexed twice
- **THEN** the second result has `skipped: true` and `messagesIndexed: 0`

#### Scenario: Resumed session appends new messages
- **WHEN** a session snapshot adds a new message and is indexed again
- **THEN** only the new message is inserted, `skipped` is false, and the stored message count is updated

#### Scenario: Session without messages
- **WHEN** a session with zero messages is first indexed
- **THEN** `messagesIndexed` is 0 and `skipped` is false

### Requirement: File-derived indexing metadata
The extension SHALL capture a session file's size and modification time before reading it so a concurrent append remains eligible for later backfill.

#### Scenario: File metadata captured before parse
- **WHEN** a session is indexed from a file path
- **THEN** the stored file metadata reflects the pre-read size and truncated modification time

### Requirement: Live session indexing
The extension SHALL index a live session from its persisted JSONL file when the session manager exposes a session file path that exists, fall back to the in-memory header and entries when that file cannot be parsed, return no result when the exposed session file path is empty (ephemeral session), and otherwise index the in-memory snapshot; live session parsing SHALL produce the same parsed message entries as disk parsing for the same entries.

#### Scenario: Persisted file is preferred over live snapshot
- **WHEN** a live session has a session file path containing a different session than the in-memory snapshot
- **THEN** the persisted file's session and messages are indexed

#### Scenario: Unparseable persisted file falls back to snapshot
- **WHEN** a live session's persisted file exists but cannot be parsed as a session
- **THEN** the in-memory session snapshot is indexed instead

#### Scenario: Ephemeral session is not indexed
- **WHEN** a live session exposes an empty session file path
- **THEN** nothing is indexed

#### Scenario: Live snapshot indexing is idempotent
- **WHEN** a live snapshot is indexed, a message is appended, and it is indexed again
- **THEN** only the new message is added and a third index makes no changes

### Requirement: Ephemeral review session cleanup
The extension SHALL remove already-indexed sessions that have no recorded session-file row and contain a user message referencing an attachment file whose name matches `pi-hermes-prompt-%prompt.md`, deleting both messages and session rows and returning the number of sessions removed; it SHALL keep file-backed sessions, file-less sessions without that attachment marker, and sessions that only quote the marker in ordinary content.

#### Scenario: Review prompt session removed
- **WHEN** a file-less session contains a user message with `<file name="/tmp/pi-hermes-prompt-abc123/prompt.md">`
- **THEN** cleanup removes that session and its messages

#### Scenario: Cross-platform temp paths matched
- **WHEN** file-less sessions reference macOS or Windows temp-directory paths matching the prompt attachment marker
- **THEN** cleanup removes them

#### Scenario: Reply before prompt still removed
- **WHEN** the review session includes an assistant reply alongside the marked prompt message
- **THEN** cleanup still removes the session

#### Scenario: Non-child sessions kept
- **WHEN** a session has file metadata, or lacks the marker, or merely quotes `pi-hermes-prompt-` in source text
- **THEN** cleanup removes nothing

### Requirement: Live indexing scheduling
The extension SHALL schedule live indexing asynchronously with a default 50 ms delay, returning false without a timer when already in progress or closed, coalescing events during an in-progress window into one pass, resetting state on completion, invoking an error callback best-effort without rejecting, and stopping all scheduling once closed.

#### Scenario: Deferred indexing does not block
- **WHEN** live indexing is scheduled with a zero delay callback captured
- **THEN** scheduling returns true, no messages are indexed before the callback runs, and running the callback indexes the snapshot

#### Scenario: Events coalesce
- **WHEN** a second schedule is requested while one is pending
- **THEN** it returns false and the single pending pass indexes all messages present at callback time

#### Scenario: Closed session ignores events
- **WHEN** live indexing is closed before an event arrives
- **THEN** scheduling returns false, no timer is created, and nothing is indexed

#### Scenario: Failure is reported without rejection
- **WHEN** live indexing throws a non-corruption error
- **THEN** the promise resolves, in-progress state resets, and the error callback receives the error

### Requirement: Live indexing corruption recovery
The extension SHALL recover from database corruption during live indexing by repairing and retrying once before reporting success.

#### Scenario: Corruption is retried
- **WHEN** the first live index attempt throws a SQLITE_CORRUPT error
- **THEN** the attempt is retried once, succeeds, and no error is reported

### Requirement: Live indexing shutdown wait and error reporting
The extension SHALL wait for an in-progress live index during shutdown for up to 5000 ms, returning true immediately when no work is pending, true when work completes before the timeout, and false on timeout; error reporting SHALL ignore the intentional database-closed error and otherwise warn with `⚠️ Live session indexing failed: <message>`.

#### Scenario: Wait completes before timeout
- **WHEN** an in-progress promise resolves within the timeout
- **THEN** waiting returns true

#### Scenario: Wait times out
- **WHEN** the in-progress promise does not resolve before a short timeout
- **THEN** waiting returns false

#### Scenario: Closed database error suppressed
- **WHEN** reporting the database-closed error and a real `database is locked` error
- **THEN** only the locked-database warning is emitted with the documented prefix

### Requirement: Backfill eligibility without retention
The extension SHALL compare each non-excluded session file's size, modification time, and projection against stored metadata without parsing matching files; with retention disabled it SHALL return true for any changed or unstored recognized session file, any metadata read failure, or when no such work exists and the last backfill timestamp is missing, invalid, or at least 24 hours old; non-session artifacts SHALL never request a backfill by themselves.

#### Scenario: Unindexed session demands backfill
- **WHEN** a session file exists with no stored metadata
- **THEN** the preflight returns true

#### Scenario: Steady state with fresh timestamp does not demand backfill
- **WHEN** all session files match stored size, mtime, and projection and the last backfill is recent
- **THEN** the preflight returns false

#### Scenario: Changed file demands backfill despite recent timestamp
- **WHEN** a session file is appended to after indexing while the last backfill timestamp is recent
- **THEN** the preflight returns true

#### Scenario: Artifacts-only directory does not demand backfill
- **WHEN** only non-session JSONL artifacts exist and the last backfill timestamp is recent
- **THEN** the preflight returns false

#### Scenario: Excluded directories ignored
- **WHEN** all session files live in excluded directories and the timestamp is recent
- **THEN** the preflight returns false

#### Scenario: Stored match avoids opening corrupted files
- **WHEN** indexed files are corrupted in place but stored metadata is updated to match their current size and mtime
- **THEN** the preflight returns false without sniffing or parsing them

#### Scenario: Missing or stale timestamp demands periodic backfill
- **WHEN** files are stored-matched but the backfill timestamp is absent or older than 24 hours
- **THEN** the preflight returns true

### Requirement: Backfill eligibility with retention
The extension SHALL ignore files older than the retention cutoff during preflight, return true for any retained changed or unstored recognized session file or metadata read failure, return false when no retained file exists even without a backfill timestamp, and otherwise return true only when the last backfill timestamp is missing, invalid, or at least 24 hours old.

#### Scenario: Retention excludes expired files from preflight
- **WHEN** retention is enabled and every file is older than the cutoff and no backfill timestamp exists
- **THEN** the preflight returns false
- **WHEN** at least one retained file exists without stored metadata
- **THEN** the preflight returns true
- **WHEN** a retained file exists and the timestamp is fresh
- **THEN** the preflight returns false

### Requirement: Backfill metadata and completion timestamp
The extension SHALL record per-file metadata containing path, session id, size, truncated modification time, indexed time, and projection key, updating existing entries on path conflict; it SHALL store the last backfill timestamp under metadata key `last_session_backfill` as an ISO timestamp, overwriting any previous value.

#### Scenario: Metadata stays in sync after append
- **WHEN** a file is indexed, appended to, re-indexed, and its metadata updated
- **THEN** a subsequent incremental pass skips the file as unchanged

#### Scenario: Timestamp upsert keeps latest value
- **WHEN** the backfill timestamp is written twice with different dates
- **THEN** the stored value is the latest ISO timestamp

### Requirement: Backfill scheduling
The extension SHALL defer preflight and discovery with a zero-delay timer, refusing duplicate scheduling while active. Preflight errors SHALL notify warning `⚠️ Session backfill check failed: <message>`. Incremental passes SHALL process up to 50 files with cutoff and exclusions applied, record completion only on error-free drain, notify warning `⚠️ Session backfill failed: <message>` on error without rejecting, and reset state.

#### Scenario: Backfill deferred and completes
- **WHEN** an unindexed session exists and scheduling is captured before the callback runs
- **THEN** scheduling returns true, nothing is indexed synchronously, and running the callback indexes the session

#### Scenario: No work means no schedule
- **WHEN** the preflight returns false
- **THEN** the deferred check completes quietly without scheduling an import pass

#### Scenario: Limit reached does not mark completion
- **WHEN** the incremental pass returns `reachedLimit: true`
- **THEN** the completion timestamp is not written

#### Scenario: Indexing failure is reported
- **WHEN** the scheduled pass throws `boom`
- **THEN** the promise resolves, state resets, and a warning containing `Session backfill failed: boom` is emitted

#### Scenario: Retention cutoff forwarded
- **WHEN** deferred discovery runs with a retention cutoff and the preflight returns false
- **THEN** the cutoff is passed to the preflight and no indexer pass runs

### Requirement: Backfill notifications and waiting
The extension SHALL notify `🧠 Session backfill complete: <indexed> indexed, <skipped> skipped, <messages> messages` once at drain, with optional suffixes ` (<n> file error(s))` and ` (<n> non-session files skipped)`, warning on errors and info otherwise. Shutdown SHALL wait at most 5000 ms.

#### Scenario: Limit reached notification is a warning
- **WHEN** a capped pass cannot schedule its continuation because of an operational failure
- **THEN** the user receives a warning that the startup limit was reached and history remains incomplete

#### Scenario: Intermediate limit
- **WHEN** a pass hits its limit with more work pending
- **THEN** progress continues without a completion notification or warning

#### Scenario: Shutdown wait timeout
- **WHEN** backfill fails to settle during shutdown
- **THEN** the wait ends within 5000 ms and no further pass starts

### Requirement: Full session import
The extension SHALL index every discovered `.jsonl` file in scope, optionally skipping files older than the retention cutoff (counted as `expiredSkipped`), silently skipping non-session artifacts (`nonSessionSkipped`, not processed), recording parse failures as `Failed to parse: <file>`, counting indexed/skipped sessions and messages, catching per-file exceptions into `errors`, and returning empty results for missing or empty directories.

#### Scenario: Disk import counts
- **WHEN** an all-sessions import runs over a valid session file
- **THEN** `sessionsProcessed`, `sessionsIndexed`, and `messagesIndexed` reflect the file and `errors` is empty

#### Scenario: Re-run skips indexed files
- **WHEN** the import runs twice over the same directory
- **THEN** the second run reports one skipped session and zero indexed sessions

#### Scenario: Corrupt session-headed file reported
- **WHEN** a file has a session-typed first line but lacks required header fields
- **THEN** it is processed and produces one parse error

#### Scenario: Artifact skipped silently
- **WHEN** a file's first line is a message entry, not a session header
- **THEN** `sessionsProcessed` is 0, `nonSessionSkipped` is 1, and `errors` is empty

#### Scenario: Retention skips expired files
- **WHEN** one session file is older than the cutoff and another is recent
- **THEN** only the recent file is indexed, `expiredSkipped` is 1, and omitting the cutoff indexes both

#### Scenario: Exclude directories honored
- **WHEN** `excludeDirs` names a project directory
- **THEN** files under that directory are not indexed

### Requirement: Incremental session import
The extension SHALL skip files matching stored metadata (counted skipped), ignore files outside the retention cutoff entirely, skip non-session artifacts without counting them against the per-run cap or errors, index changed files newest modification time first under a default cap of 50 and report `reachedLimit: true` when more remain, and support optional project scoping and exclusions.

#### Scenario: Unchanged file skipped without parsing
- **WHEN** an already-indexed file is unchanged
- **THEN** the incremental pass reports zero processed, one skipped, and no errors

#### Scenario: Changed file appends new messages
- **WHEN** a session file gains a new message and the incremental pass runs
- **THEN** one message is added and the stored total reflects the appended message

#### Scenario: Existing session without file metadata is parsed
- **WHEN** a session row exists from direct indexing but the file has no stored metadata
- **THEN** the incremental pass parses the file and adds missing messages

#### Scenario: Newest files win under the cap
- **WHEN** two changed files exist and the cap is one
- **THEN** only the newer file is indexed and `reachedLimit` is true

#### Scenario: Artifacts do not consume the cap
- **WHEN** three non-session artifacts and one real session exist with a cap of one
- **THEN** `nonSessionSkipped` is 3 and the real session is indexed

#### Scenario: Retention skips expired changes
- **WHEN** a file outside the retention cutoff is not stored in the index
- **THEN** it is not processed or counted as skipped and adds no session

### Requirement: Session statistics
The extension SHALL report total indexed sessions, total indexed messages, and per-project session and message counts grouped by project ordered by session count descending.

#### Scenario: Empty database stats
- **WHEN** no sessions are indexed
- **THEN** totals are zero and the project list is empty

#### Scenario: Stats after indexing
- **WHEN** sessions from multiple projects are indexed
- **THEN** totals and per-project session/message counts match the indexed data

### Requirement: Retention pruning
The extension SHALL compute a retention cutoff as now minus retention days when days is positive and no cutoff for zero, negative, or undefined values; pruning SHALL remove sessions whose file modification time is strictly before the cutoff, or without file metadata whose start timestamp is strictly before it, deleting their messages and returning removed session/message counts, keeping boundary sessions, and returning zero when nothing is eligible or on repeat calls.

#### Scenario: Old sessions pruned with messages
- **WHEN** an old session and a recent session are indexed and pruning runs for 30 days
- **THEN** one session and its two messages are removed while the recent session remains

#### Scenario: Boundary kept
- **WHEN** a session started 10 days ago is pruned with a 30-day window
- **THEN** nothing is removed

#### Scenario: Repeat pruning is idempotent
- **WHEN** pruning runs twice over the same old session
- **THEN** the second call returns zero sessions and zero messages removed

#### Scenario: Pruned files not re-indexed
- **WHEN** an expired file is pruned and a later incremental pass uses the retention cutoff
- **THEN** the file is skipped and the session count stays zero

### Requirement: Sessions directory resolution
The extension SHALL resolve the startup backfill sessions directory as `<agent root>/sessions`, where the agent root is `PI_CODING_AGENT_DIR` if set or `~/.pi/agent`, without honoring `PI_CODING_AGENT_SESSION_DIR`; the `/memory-index-sessions` command SHALL resolve its sessions directory once at module load from `PI_CODING_AGENT_SESSION_DIR` when set, otherwise `<agent root>/sessions`.

#### Scenario: Backfill ignores the session directory override
- **WHEN** `PI_CODING_AGENT_SESSION_DIR` is set
- **THEN** startup backfill still targets `<agent root>/sessions`

#### Scenario: Manual command honors the override
- **WHEN** `PI_CODING_AGENT_SESSION_DIR` is set at module load
- **THEN** `/memory-index-sessions` scans that directory

### Requirement: Manual index sessions registration and preflight
The extension SHALL register command `/memory-index-sessions` with description `Import past Pi sessions into the search database`; its handler SHALL scan the resolved sessions directory, report session-file and non-session-skip counts across projects, open the session database at `<agent root>/pi-hermes-memory` with configured `userMessageCustomTypes` (independent of any configured memory directory), and import all sessions honoring `sessionRetentionDays` and `sessionIndexExclude`.

#### Scenario: Command registration
- **WHEN** the extension registers commands
- **THEN** `memory-index-sessions` is registered with the documented description and handler

#### Scenario: Preflight reports discovered and skipped files
- **WHEN** the handler scans a sessions directory containing session files and artifacts
- **THEN** the notification reports the session file count across projects and mentions skipped non-session files

### Requirement: Manual index sessions notification and cleanup
The handler SHALL notify a summary containing sessions processed, indexed, skipped, non-session skipped when present, expired skipped when present, messages indexed, per-project breakdown, database totals, and up to three errors plus `... and <n> more` when more exist; SHALL close the database afterward; and SHALL notify `❌ Session indexing failed: <message>` if the command fails.

#### Scenario: Summary and error list
- **WHEN** indexing completes with errors
- **THEN** the notification includes counts, totals, up to three error lines, and an overflow count when more errors exist

#### Scenario: Handler failure is reported
- **WHEN** indexing throws during command execution
- **THEN** the UI receives an error notification prefixed `❌ Session indexing failed:` and the database is closed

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

### Requirement: Responsive history discovery
Startup SHALL defer directory enumeration and eligibility checks until after returning control, yield during discovery even for skipped files, and report discovery counts without percentages until totals are known. Interactive progress SHALL refresh within one second of new progress without repeated notifications.

#### Scenario: Cold library
- **WHEN** 10,000 eligible files exist at startup
- **THEN** the prompt can accept input before enumeration finishes and progress advances during indexing

#### Scenario: Warm library
- **WHEN** all discovered files match their checkpoints
- **THEN** foreground events run during discovery and no unchanged file is reparsed

### Requirement: Continuous bounded catch-up
One owner per index SHALL process successive newest-first passes of at most 50 files, yielding to foreground work between batches. Only a successful drain SHALL mark completion. Stopping SHALL preserve published checkpoints.

#### Scenario: More than one pass
- **WHEN** 101 changed sessions are eligible
- **THEN** all become searchable without restarting and completion is recorded only after the final pass

#### Scenario: Interrupted import
- **WHEN** Pi closes after a committed file and during the next file
- **THEN** restart skips the unchanged committed file and imports the unfinished file without duplicate rows

#### Scenario: Concurrent imports
- **WHEN** two sessions and a compatible manual import request the same history
- **THEN** only one import runs at once and the manual request retains full import semantics including damaged-file retries

#### Scenario: Different history roots
- **WHEN** the manual sessions directory differs from the startup directory
- **THEN** the manual import processes its own root without racing the startup writer

### Requirement: One history owner across processes
Pi sessions sharing an index SHALL elect one history importer before enumeration. Followers SHALL reuse compatible results silently, retain access to committed history and live indexing, and allow one eligible successor to resume after owner loss. Former owners SHALL NOT publish rows or completion after takeover.

#### Scenario: Concurrent cold starts
- **WHEN** five Pi processes open the same index and history scope while the first import is running
- **THEN** one process enumerates history and the others can search and index live messages without contention warnings

#### Scenario: Lost history owner
- **WHEN** the importer exits after publishing a file and two followers attempt takeover
- **THEN** one resumes outstanding files and the committed messages appear once

#### Scenario: Suspended importer returns
- **WHEN** the previous importer resumes after another process has taken ownership
- **THEN** it cannot publish stale rows, counters or completion
