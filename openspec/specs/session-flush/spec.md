# session-flush Specification

## Purpose
Specify how the extension makes one bounded best-effort memory save before session compaction and before session shutdown, using direct completion first and a watchdog-guarded child subprocess for the remaining budget.

## Requirements

### Requirement: Flush triggers and gates
The extension SHALL attempt a flush before compaction when `flushOnCompact` is true and before shutdown when `flushOnShutdown` is true, skipping reload shutdowns and sessions with fewer than `flushMinTurns` user turns.

#### Scenario: Compact and shutdown defaults
- **WHEN** a session ends or compacts with default configuration
- **THEN** `session_before_compact` triggers a flush and `session_shutdown` triggers a flush

#### Scenario: Disable flags
- **WHEN** `flushOnCompact` is false
- **THEN** compaction does not trigger a flush
- **AND** when `flushOnShutdown` is false, shutdown does not trigger a flush

#### Scenario: Reload shutdown skipped
- **WHEN** `session_shutdown` is emitted with `reason: "reload"`
- **THEN** no flush runs, whether direct or subprocess

#### Scenario: Minimum user turns
- **WHEN** fewer than `flushMinTurns` (default 6) user messages have ended
- **THEN** no flush completion or child process is started

#### Scenario: User turn counting
- **WHEN** `message_end` delivers user-role messages or custom messages whose `customType` is in `userMessageCustomTypes`
- **THEN** those messages count toward `flushMinTurns`

### Requirement: Flush conversation snapshot
The extension SHALL build the flush conversation from session branch messages prefixed with `[USER]: ` or `[ASSISTANT]: `, respecting `flushRecentMessages` without being affected by `reviewRecentMessages`, and SHALL skip the flush silently when the branch cannot be read.

#### Scenario: Default full conversation
- **WHEN** `flushRecentMessages` is 0 or unset
- **THEN** the flush prompt includes the oldest and newest conversation messages

#### Scenario: Recent-message window
- **WHEN** `flushRecentMessages` is 3
- **THEN** the flush prompt includes only the 3 most recent message parts

#### Scenario: Review window does not affect flush
- **WHEN** `reviewRecentMessages` is 2 and `flushRecentMessages` is 0
- **THEN** the flush prompt still includes the oldest messages

#### Scenario: Empty branch
- **WHEN** the session branch has no messages
- **THEN** the flush still runs with the flush prompt and no conversation lines

#### Scenario: Stale context
- **WHEN** reading the session branch throws
- **THEN** the flush is skipped silently

### Requirement: Flush prompt construction and target routing
The extension SHALL include current memory, current user profile, optional current project memory, and the conversation in flush prompts, with target routing matching project-store availability.

#### Scenario: Project routing by store availability
- **WHEN** a project store is available
- **THEN** the direct flush prompt includes `--- Current Project Memory ---` and routing guidance allows `target: "project"` for project-specific facts
- **AND** when no project store is available the prompt omits project memory and instructs not to emit `target: "project"`, using `target: "memory"` instead

#### Scenario: Direct flush prompt sections
- **WHEN** direct transport is used on compact with no project store
- **THEN** the system prompt carries routing guidance and the user prompt contains `--- Conversation ---` and prefixed conversation parts

#### Scenario: Subprocess flush message shape
- **WHEN** the subprocess transport is used
- **THEN** the child prompt contains the flush instructions, target routing guidance, a `--- Conversation ---` header, and the prefixed conversation parts

### Requirement: Compact and shutdown time budgets
The extension SHALL cap compact flushes at `flushCompactTimeoutMs` (default 60,000 ms, configured values honored) and shutdown flushes at a fixed 10,000 ms independent of `flushCompactTimeoutMs`, treating a non-positive timeout as a silent skip.

#### Scenario: Compact ceiling
- **WHEN** `flushCompactTimeoutMs` is unset
- **THEN** the compact flush direct completion timeout is 60,000 ms

#### Scenario: Configured compact ceiling
- **WHEN** `flushCompactTimeoutMs` is 120,000 ms
- **THEN** the compact flush direct completion timeout is 120,000 ms

#### Scenario: Shutdown fixed cap
- **WHEN** `flushCompactTimeoutMs` is 120,000 ms and a shutdown flush is attempted with subprocess transport
- **THEN** the child budget is 10,000 ms (10,000 ms plus 5,000 ms watchdog grace for the outer exec timeout)

#### Scenario: Non-positive budget
- **WHEN** `flushCompactTimeoutMs` is 0 or negative
- **THEN** no direct completion or child process runs and no notification is shown

### Requirement: Shared budget accounting and handoff
The extension SHALL derive a single linked abort signal for the flush budget and SHALL give the subprocess fallback only the remaining budget after direct completion, never a second copy of the ceiling, with a 5,000 ms minimum spawn floor floored by the budget.

#### Scenario: Remaining budget calculation
- **WHEN** the compact budget is 60,000 ms and nothing or 2,000 ms has elapsed
- **THEN** the remaining subprocess timeout is 60,000 ms or 58,000 ms respectively
- **AND** a remaining time below the floor, at 56,000 ms elapsed, yields no subprocess

#### Scenario: Spawn floor boundaries
- **WHEN** remaining time equals the 5,000 ms floor
- **THEN** the subprocess runs with 5,000 ms
- **AND** a tiny 3,000 ms budget allows a first child at 3,000 ms only when nothing has elapsed, and skips after any spend

#### Scenario: Non-positive or spent budget
- **WHEN** the budget is non-positive or elapsed time meets or exceeds it
- **THEN** the handoff is `budget_exhausted`
- **AND** a negative elapsed measurement is clamped to zero

#### Scenario: Session abort takes precedence
- **WHEN** the session signal is already aborted
- **THEN** the handoff is `session_aborted` even if budget remains

#### Scenario: Linked signal behavior
- **WHEN** the compact event supplies a session signal and the budget timer or session signal aborts
- **THEN** the direct completion receives a derived signal that aborts on either event, not the raw session signal
- **AND** the signal passed to `pi.exec` is `undefined` because the watchdog owns cancellation

### Requirement: Direct-first transport and fallback
The extension SHALL attempt direct completion first by default (`reviewTransport` unset or `"direct"`) and SHALL fall through to the subprocess with the leftover budget when direct returns `ok: false` or throws, while `"subprocess"` skips direct entirely.

#### Scenario: Direct success ends the flush
- **WHEN** direct completion returns `ok: true`
- **THEN** no subprocess runs and no notification is shown

#### Scenario: Direct miss falls back with leftover
- **WHEN** direct completion returns `ok: false` after 2,000 ms of a 60,000 ms compact budget
- **THEN** one subprocess runs with a 58,000 ms budget (58,000 ms plus 5,000 ms grace on `pi.exec`)

#### Scenario: Direct throw falls back with leftover
- **WHEN** direct completion throws after 2,000 ms
- **THEN** the error is swallowed and the subprocess runs with the leftover budget

#### Scenario: Forced subprocess transport
- **WHEN** `reviewTransport` is `"subprocess"`
- **THEN** direct completion is not called and one child runs with the full compact budget

#### Scenario: Direct failure during shutdown
- **WHEN** direct completion fails or throws during a shutdown flush
- **THEN** the subprocess fallback still runs with the remaining shutdown budget

### Requirement: Memory readiness and error resilience
The extension SHALL treat flush as best-effort so failures never throw into compaction or shutdown, and SHALL skip the flush when memory readiness fails.

#### Scenario: Memory readiness failure
- **WHEN** the memory-ready hook throws
- **THEN** no direct completion or child process runs and no error propagates

#### Scenario: Execution failure does not block compaction
- **WHEN** the subprocess execution throws during compact
- **THEN** `session_before_compact` still resolves and compaction continues

#### Scenario: Shutdown awaiting
- **WHEN** `session_shutdown` fires with a bounded flush in progress
- **THEN** the shutdown handler awaits the flush before resolving

#### Scenario: Shutdown execution failure
- **WHEN** direct or child execution fails during shutdown
- **THEN** `session_shutdown` resolves without rejecting and without notification

#### Scenario: Concurrent compact and shutdown
- **WHEN** compact and shutdown events both occur
- **THEN** both flushes run

### Requirement: Compact failure notifications
The extension SHALL notify a warning only for compact flushes when the failure is not caused by session cancellation, and SHALL stay silent for shutdown flushes.

#### Scenario: Budget exhausted before spawn
- **WHEN** direct completion consumes the full 60,000 ms compact budget
- **THEN** one warning says the flush did not save, reports `timed out after 60000ms`, mentions `flushCompactTimeoutMs`, and notes compaction continues
- **AND** no child runs

#### Scenario: Too little budget remains
- **WHEN** direct completion leaves 2,000 ms of a 60,000 ms budget
- **THEN** no child runs and one warning reports `only 2000ms left of the 60000ms budget` rather than a timeout

#### Scenario: Non-zero child exit
- **WHEN** the fallback child exits with code 124
- **THEN** one warning reports `child exited with code 124` and mentions `flushCompactTimeoutMs`

#### Scenario: Child killed with zero code
- **WHEN** the child result reports `killed: true` with exit code 0
- **THEN** one warning reports `child was killed before it saved`

#### Scenario: Child execution error
- **WHEN** the child execution throws during compact
- **THEN** one warning includes the error detail and `flushCompactTimeoutMs`

#### Scenario: Cancellation stays silent
- **WHEN** the compact signal is aborted before or during direct completion
- **THEN** no child runs and no notification is shown

#### Scenario: Shutdown never notifies
- **WHEN** a shutdown flush times out, is killed, or throws
- **THEN** no notification is shown
