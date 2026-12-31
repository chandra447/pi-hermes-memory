# correction-detection Specification

## Purpose
Specify real-time detection of user corrections and the immediate, rate-limited memory save that records the correction and stores a correction-category failure memory.

## Requirements

### Requirement: Detection enablement
The extension SHALL enable correction detection by default (`correctionDetection: true`) and SHALL register no correction handlers at all when `correctionDetection` is false.

#### Scenario: Disabled detection
- **WHEN** `correctionDetection` is false
- **THEN** no `message_end` or `turn_end` handlers are registered and no correction save occurs

### Requirement: Two-pass correction classification
The extension SHALL classify a text as a correction by checking negative patterns first, then strong patterns, and finally weak patterns, where a weak pattern triggers only when it matches at the start of the text and the remainder contains a directive word as a whole word.

#### Scenario: Strong patterns always trigger
- **WHEN** text matches a strong pattern such as `don't do that`, `not like that`, `I said use yarn`, `I told you already`, `we already discussed this`, `please don't commit yet`, or `that's not what I asked for`
- **THEN** the text is classified as a correction regardless of any directive remainder

#### Scenario: Negative patterns suppress positives
- **WHEN** text matches a negative pattern such as `no worries, I'll handle it`, `no problem`, `no thanks`, `no need to change that`, `actually, that looks great`, `actually, perfect`, `actually, that's correct`, `stop there`, `stop here`, or `stop for now`
- **THEN** the text is not classified as a correction even if a positive pattern also matches

#### Scenario: Weak patterns require a directive clause
- **WHEN** text starts with a weak pattern such as `no,`, `wrong,`, `actually,`, or `stop,` and the remainder contains a directive word such as `use`, `fix`, `delete`, `the`, `that`, `do`, or `don't`
- **THEN** the text is classified as a correction
- **AND** a weak prefix without a directive remainder, such as `no just kidding`, is not a correction

#### Scenario: Weak patterns must match at the start
- **WHEN** a weak pattern matches only later in the text rather than at index 0
- **THEN** the weak pattern does not trigger

#### Scenario: Case insensitivity
- **WHEN** pattern text is uppercase or mixed case such as `DON'T DO THAT`, `I Told You Already`, or `No Worries`
- **THEN** matching behaves the same as lowercase

#### Scenario: Non-corrections ignored
- **WHEN** text is a normal message or empty string such as `yes, do that`, `looks good`, `thanks`, `please continue`, or ``
- **THEN** it is not classified as a correction

### Requirement: Configurable correction patterns and directives
The extension SHALL let configuration replace the default pattern lists and directive words: `correctionStrongPatterns`, `correctionWeakPatterns`, `correctionNegativePatterns`, and `correctionDirectiveWords`.

#### Scenario: Custom lists replace defaults
- **WHEN** `correctionStrongPatterns` is configured
- **THEN** only the configured regular expressions are used for strong matching, so default strong phrases no longer trigger if the configured list is empty or does not match
- **AND** `correctionNegativePatterns` and `correctionWeakPatterns` behave the same when configured

#### Scenario: Invalid regular expressions ignored
- **WHEN** a configured pattern list contains invalid regex syntax
- **THEN** invalid entries are ignored while valid entries in the same list still apply

#### Scenario: Configured patterns are case-insensitive
- **WHEN** a configured pattern string is compiled without an explicit case-insensitivity flag of its own
- **THEN** it is matched case-insensitively

#### Scenario: Custom directive words
- **WHEN** `correctionDirectiveWords` is configured
- **THEN** weak patterns require one of the configured directive words as a whole word
- **AND** an explicit empty directive-word list means weak patterns never trigger

### Requirement: Live correction capture
The extension SHALL capture the first 500 characters of extracted text from each user message (including configured custom user message types) at `message_end`, keep the latest matching correction as pending, and ignore non-user messages and messages without text.

#### Scenario: Capture user correction
- **WHEN** a user-role `message_end` text is classified as a correction
- **THEN** that extracted text (truncated to 500 characters) becomes the pending correction for the next `turn_end`

#### Scenario: Latest matching correction wins
- **WHEN** multiple user correction messages arrive before the next `turn_end`
- **THEN** the most recent matching text is used

#### Scenario: Custom user message types
- **WHEN** a custom message has a `customType` listed in `userMessageCustomTypes`
- **THEN** its text can trigger correction detection and is included in the recent conversation snapshot
- **AND** custom messages with unlisted types are ignored

#### Scenario: Non-user messages ignored
- **WHEN** an assistant, tool-result, or non-listed custom message ends
- **THEN** it neither creates nor replaces a pending correction

#### Scenario: Message text extraction and truncation
- **WHEN** a message has string content, multiple text blocks, or non-text blocks
- **THEN** string content or text blocks joined with newlines are used, non-text blocks contribute no text, and detection and pending text see at most the first 500 characters

#### Scenario: Non-matching or empty text
- **WHEN** a user message is not a correction or has no extractable text
- **THEN** it does not create or replace a pending correction

### Requirement: Turn-end trigger and rate limiting
The extension SHALL trigger a correction save on `turn_end` only when a pending correction exists, no correction save is already in progress, and at least 3 turns without a pending correction have elapsed since the last correction save; the counter starts at 3, increments only on `turn_end` events with no pending correction, and a pending correction arriving before the threshold is dropped rather than queued and does not increment the counter.

#### Scenario: First correction triggers immediately
- **WHEN** a pending correction exists and no correction save has occurred yet
- **THEN** the correction save runs on the next `turn_end`

#### Scenario: Counter advances only on idle turns
- **WHEN** `turn_end` events occur with no pending correction
- **THEN** the counter since the last correction save increments
- **AND** once it reaches 3 a later pending correction triggers a save

#### Scenario: Rate-limited correction is dropped
- **WHEN** a correction save has just run (counter 0) and a new pending correction reaches its `turn_end` before 3 no-pending turns have accrued
- **THEN** no correction save starts, the pending correction is cleared without being queued, and that turn does not increment the counter

#### Scenario: Pending correction consumed once
- **WHEN** a `turn_end` fires with a pending correction
- **THEN** the pending correction is cleared before processing

#### Scenario: Concurrent turn-end handling
- **WHEN** a correction save is in progress and another `turn_end` fires
- **THEN** the second event does not start a concurrent save and any pending correction remains pending

#### Scenario: No correction pending
- **WHEN** `turn_end` fires with no pending correction
- **THEN** no completion or child process starts

#### Scenario: Empty branch with pending correction
- **WHEN** a pending correction exists and `sessionManager.getBranch()` returns no messages
- **THEN** the correction save still runs with an empty recent conversation section

### Requirement: Memory readiness before correction save
The extension SHALL ensure memory is ready before building the correction prompt, and when readiness fails it SHALL keep the pending correction for a later turn without consuming the successful-save rate limit.

#### Scenario: Readiness succeeds
- **WHEN** the memory-ready hook succeeds
- **THEN** the correction save proceeds and the rate-limit counter is reset

#### Scenario: Readiness fails
- **WHEN** the memory-ready hook throws
- **THEN** the pending correction is retained for the next turn, no LLM or child call is made, and the rate-limit counter is unchanged

### Requirement: Correction prompt contents
The extension SHALL build the correction prompt with current memory, current user profile, optional project memory, the user correction to save, and the 6 most recent conversation messages prefixed by role, with each message contributing at most 500 characters of extracted text.

#### Scenario: Prompt sections
- **WHEN** a correction save runs
- **THEN** the request includes `--- Current Memory ---`, `--- Current User Profile ---`, the user correction text, and `--- Recent Conversation ---` with `[USER]: ` and `[ASSISTANT]: ` prefixes
- **AND** a `--- Current Project Memory ---` section and project target routing appear only when a project store is available

#### Scenario: Direct versus subprocess prompt
- **WHEN** direct transport is used
- **THEN** the request carries the direct correction system prompt and routing guidance
- **AND** when subprocess transport is used the child prompt contains the correction-save instructions, routing guidance, and the prompt body

#### Scenario: Recent conversation window
- **WHEN** the session branch contains more than 6 messages
- **THEN** only the 6 most recent message parts are included in the correction prompt

#### Scenario: Recent conversation message truncation
- **WHEN** a conversation message has more than 500 characters of text
- **THEN** only its first 500 characters appear in the recent conversation section

### Requirement: Correction save transport and success notification
The extension SHALL run correction saves through direct completion by default with a 30,000 ms timeout, fall back to a subprocess on failure, skip direct when `reviewTransport` is `"subprocess"`, and notify only when the save persisted memory.

#### Scenario: Direct success persists memory
- **WHEN** direct completion returns `ok: true` with `appliedCount > 0`
- **THEN** the notification `🔧 Correction detected — memory updated` is shown at info level and no subprocess runs

#### Scenario: Direct success with zero applied
- **WHEN** direct completion returns `ok: true` with `appliedCount` 0
- **THEN** no subprocess runs and no memory-updated notification is shown

#### Scenario: Direct failure or throw falls back
- **WHEN** direct completion returns `ok: false` or throws
- **THEN** one subprocess correction save runs

#### Scenario: Forced subprocess transport
- **WHEN** `reviewTransport` is `"subprocess"`
- **THEN** direct completion is not called and the correction runs as a child subprocess

#### Scenario: Subprocess success detection
- **WHEN** the correction child exits with code 0 and its trimmed stdout is non-empty and does not contain `nothing to save` case-insensitively
- **THEN** the memory-updated notification is shown

#### Scenario: Child context and timeout
- **WHEN** a correction child is launched
- **THEN** it receives the active cwd and active model, a 30,000 ms child timeout (35,000 ms on `pi.exec`), the active session signal, and model/thinking override arguments when configured (thinking defaults to `off` when only a model override is set)

### Requirement: Correction failure memory recording
When a correction completion attempt returns, the extension SHALL record the correction as a failure memory with category `correction`, the extracted directive text, and the reason `User corrected the agent`, regardless of whether the LLM save persisted memory.

#### Scenario: Directive extraction
- **WHEN** the correction text starts with a starter such as `no`, `wrong`, `actually`, `stop`, `don't`, `that's not`, `I said`, or `I told you` and optional punctuation or a leading `please`
- **THEN** the stored failure content omits that starter and surrounding whitespace, falling back to the full text if stripping would empty it

#### Scenario: Failure fields
- **WHEN** a correction completion attempt returns (direct success, direct failure with subprocess fallback, or non-zero child exit)
- **THEN** a failure memory is added with category `correction`, the extracted directive as content, and failure reason `User corrected the agent`
- **AND** the failure is recorded even when the LLM save applied zero memories

#### Scenario: Project scoping
- **WHEN** a project store is active for the session
- **THEN** the failure memory is attributed to the current project but its content does not include the project name
- **AND** without an active project store the failure has no project attribution

#### Scenario: Latest correction used
- **WHEN** the conversation contains an earlier instruction and a later correction
- **THEN** the recorded failure uses the latest correction message, not the earlier user message

#### Scenario: Best-effort failure storage
- **WHEN** SQLite synchronization or failure storage fails
- **THEN** the correction handling still completes without breaking the session
