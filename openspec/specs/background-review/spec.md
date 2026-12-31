# background-review Specification

## Purpose
Specify the background learning loop that periodically auto-saves memory through direct or subprocess completions, together with the shared model-fallback, authentication, response-parsing, memory-operation, and child-process watchdog contracts it uses.

## Requirements

### Requirement: Nudge cadence counters
The extension SHALL trigger background review when either the turn threshold (`nudgeInterval`, default 10) or the cumulative assistant tool-call threshold (`nudgeToolCalls`, default 15) is reached, provided `reviewEnabled` is true, no review is already active, the session is not cancelled, and at least 3 user turns have been counted.

#### Scenario: Turn threshold triggers review
- **WHEN** 3 user messages have ended and `nudgeInterval` (default 10) `turn_end` events have occurred
- **THEN** exactly one background review is started
- **AND** both the turn and tool-call counters are reset to zero

#### Scenario: Tool-call threshold triggers review with few turns
- **WHEN** at least 3 user turns exist, fewer than `nudgeInterval` turns have occurred, and assistant messages have accumulated at least `nudgeToolCalls` content blocks of type `toolCall` across `turn_end` events since the last review
- **THEN** a background review is started
- **AND** text content blocks do not count as tool calls
- **AND** tool-call counting does not accumulate while `reviewEnabled` is false, a review is in flight, or the session is cancelled

#### Scenario: Insufficient user turns suppresses review
- **WHEN** fewer than 3 user messages have ended
- **THEN** no review is started even when the turn or tool-call threshold is met

#### Scenario: Review disabled or already active
- **WHEN** `reviewEnabled` is false, or a review is still in flight
- **THEN** no additional review is started

#### Scenario: Assistant messages do not count as user turns
- **WHEN** `message_end` events are delivered for assistant messages only
- **THEN** the user-turn count remains below 3 and no review starts

#### Scenario: Non-user custom messages and configured native input
- **WHEN** `message_end` delivers a message whose role is `custom` and whose `customType` is listed in `userMessageCustomTypes`
- **THEN** it counts as a user turn
- **AND** custom messages with other types do not count

### Requirement: Conversation snapshot for review
The extension SHALL build the review conversation from session branch entries using `[USER]: ` for user-role messages and `[ASSISTANT]: ` for every other message with text (including assistant and tool-result messages), joining parts with a blank line, and SHALL normally include every message part but limit the prompt to the most recent `reviewRecentMessages` parts when that value is a positive finite number.

#### Scenario: Full conversation by default
- **WHEN** `reviewRecentMessages` is 0 or unset and the session branch has 10 messages
- **THEN** the review prompt contains the oldest and newest messages

#### Scenario: Recent-message window
- **WHEN** `reviewRecentMessages` is 3
- **THEN** only the 3 most recent message parts appear in the review prompt

#### Scenario: Flush limit does not affect review
- **WHEN** `flushRecentMessages` is set to 2 while `reviewRecentMessages` is 0
- **THEN** the review prompt still includes the oldest messages

#### Scenario: Short conversation guard uses full history
- **WHEN** the full branch has fewer than 4 message parts
- **THEN** no review request is made even if the thresholds were met
- **AND** the guard is evaluated before the recent-message window is applied

#### Scenario: Branch read failure is tolerated
- **WHEN** reading the session branch throws
- **THEN** the review attempt is skipped without surfacing an error or crashing the agent

#### Scenario: Message text extraction and truncation
- **WHEN** a message carries string content, multiple text blocks, or non-text blocks such as tool calls
- **THEN** text blocks are joined with newlines, non-text blocks contribute no prompt text, and each message contributes at most 500 characters
- **AND** entries with no extractable text are skipped

#### Scenario: Non-user message prefixes
- **WHEN** the branch contains assistant or tool-result messages with text content
- **THEN** each is rendered with the `[ASSISTANT]: ` prefix

#### Scenario: Memory readiness before review
- **WHEN** a memory-ready hook is supplied and a review triggers
- **THEN** the hook is awaited before memory stores are read for the prompt
- **AND** if the session is cancelled while waiting, no completion or child process starts

### Requirement: Review prompt construction and target routing
The extension SHALL construct review prompts containing sections for current memory, current user profile, optional current project memory, and the conversation to review, and SHALL route targets according to project-store availability.

#### Scenario: Project store present
- **WHEN** an active project memory store exists
- **THEN** the prompt includes a Current Project Memory section and instructions allowing `target: "project"` for project-specific facts
- **AND** instructions cover global facts to `target: "memory"` and failures or corrections to `target: "failure"`

#### Scenario: No project store
- **WHEN** no project memory store exists
- **THEN** the prompt omits the Current Project Memory section
- **AND** the routing instructions say not to emit `target: "project"` and to use `target: "memory"` instead

#### Scenario: Direct and subprocess prompt shapes differ
- **WHEN** the subprocess review prompt is built versus the direct review prompt
- **THEN** the subprocess prompt includes the combined review instructions referring to saving through `memory_add`
- **AND** the direct user prompt contains the memory sections and conversation but not those subprocess saving instructions

#### Scenario: Empty memory stores render placeholders
- **WHEN** current memory or user profile is empty
- **THEN** the corresponding prompt section renders `(empty)`

### Requirement: Direct review transport is the default
The extension SHALL use the in-process direct completion transport by default (`reviewTransport` unset or `"direct"`), and SHALL complete a successful direct review without invoking a subprocess.

#### Scenario: Successful direct review saves memory
- **WHEN** the direct review returns `ok: true` with `appliedCount > 0`
- **THEN** the notification `💾 Memory auto-reviewed and updated` is shown at info level
- **AND** no child subprocess is started

#### Scenario: Successful direct review with no operations
- **WHEN** the direct review returns `ok: true` with `appliedCount` 0
- **THEN** no review-success notification is shown and no subprocess is started

#### Scenario: Forced subprocess transport
- **WHEN** `reviewTransport` is `"subprocess"`
- **THEN** the direct transport is not attempted and the review runs as a child subprocess

### Requirement: Direct review failure falls back to subprocess
The extension SHALL fall back to the subprocess transport when the direct transport fails, throws, or is unavailable, except when the direct result is successful or reports `empty` or `aborted`.

#### Scenario: Direct failure triggers subprocess
- **WHEN** the direct review returns `ok: false` with `fallbackReason` such as `no_model`, `no_auth`, `parse_error`, or `provider_error`
- **THEN** one subprocess review is started with the same conversation snapshot

#### Scenario: Direct exception triggers subprocess
- **WHEN** the direct review throws an error
- **THEN** the error is caught and one subprocess review is started

#### Scenario: Empty or aborted direct result does not fall back
- **WHEN** the direct review returns `ok: false` with `fallbackReason` `empty` or `aborted`
- **THEN** no subprocess fallback is started

### Requirement: Subprocess review context and timeout
The extension SHALL run subprocess reviews with the session's current working directory and resolved active model, the configured `reviewCompletionTimeoutMs` completion timeout (default 120,000 ms), and a session-scoped cancellation signal that is independent of the interactive turn signal.

#### Scenario: Inherited cwd and model
- **WHEN** a subprocess review starts in a session with cwd `/tmp/local-session` and model `local-llama/local-9b`
- **THEN** the child receives that cwd and the `--model local-llama/local-9b` argument
- **AND** `llmModelOverride` takes precedence over the active model when configured

#### Scenario: Turn abort does not cancel review
- **WHEN** the interactive turn's abort signal is aborted while a subprocess review is pending
- **THEN** the review child's signal remains un-aborted

#### Scenario: Effective thinking default for child reviews
- **WHEN** `llmModelOverride` is configured without `llmThinkingOverride`
- **THEN** the child review runs with `--thinking off`
- **AND** an explicit `llmThinkingOverride` is passed instead

#### Scenario: Watchdog grace over pi.exec timeout
- **WHEN** the review child is launched through the watchdog with a 120,000 ms timeout
- **THEN** the outer `pi.exec` timeout is 125,000 ms

### Requirement: Review completion notifications and diagnostics
The extension SHALL notify on successful subprocess saves and SHALL show one warning when both transports fail, using cleaned diagnostic details.

#### Scenario: Subprocess success notifies unless nothing was saved
- **WHEN** the subprocess exits with code 0 and its trimmed stdout is non-empty and does not contain `nothing to save` case-insensitively
- **THEN** the notification `💾 Memory auto-reviewed and updated` is shown at info level
- **AND** stdout containing `Nothing to save.` or empty stdout shows no auto-reviewed notification

#### Scenario: Both transports fail
- **WHEN** direct review failed and the subprocess also exits non-zero or throws
- **THEN** one warning notification reports that both transports failed, includes the direct diagnostic detail and subprocess diagnostic detail, and suggests checking the active model/provider or setting `llmModelOverride`

#### Scenario: Diagnostic cleaning
- **WHEN** subprocess stderr contains ANSI escape codes and `Warning: No models match pattern ...` startup warnings
- **THEN** the warning omits ANSI codes and those model-scope warning lines
- **AND** if filtering would leave nothing, the original ANSI-stripped stderr is preserved
- **AND** a non-zero exit with no usable stderr/stdout is reported as `exit code N`
- **AND** direct and subprocess warning details have whitespace collapsed to single spaces and are truncated to 300 characters

#### Scenario: Child execution exception is swallowed
- **WHEN** the subprocess execution throws
- **THEN** the background review does not crash the agent and, if direct had already failed, one warning is emitted

### Requirement: Session shutdown cancellation of background review
The extension SHALL abort the session-scoped review signal on `session_shutdown`, wait for an in-flight review up to a 1,000 ms grace bound, stay silent after cancellation, and never start a new review or fallback in a cancelled session.

#### Scenario: Shutdown aborts and waits
- **WHEN** `session_shutdown` fires while a review is in flight
- **THEN** the review signal is aborted and the shutdown handler waits up to the grace bound for the review to settle
- **AND** repeated `session_shutdown` calls reuse the same shutdown promise

#### Scenario: Shutdown returns after grace when review ignores abort
- **WHEN** the in-flight review ignores the abort signal
- **THEN** the shutdown handler still resolves after the grace bound (default 1,000 ms) without waiting forever

#### Scenario: No notifications or work after cancellation
- **WHEN** the session has been cancelled by `session_shutdown`
- **THEN** no success or failure notification is shown, no fallback subprocess starts, and later `turn_end` events start no review

### Requirement: Model chain and fallback order
The extension SHALL resolve direct review models from `llmModelOverride` followed by `llmFallbackModels` (trimmed, deduplicated, preserving order), matching exact model references case-insensitively by `provider/id` or model id, and SHALL fall back to the active session model when no configured reference resolves.

#### Scenario: Override and fallback chain
- **WHEN** `llmModelOverride` is `p1/m1` and `llmFallbackModels` contains `p2/m2`
- **THEN** the direct completion tries `m1` first and, on `no_auth`, `provider_error`, `parse_error`, `empty_response`, or per-model abort/timeout failures while the caller signal is alive, tries `m2` next
- **AND** an `empty` result (a valid operations array of length 0) ends the chain without trying `m2`

#### Scenario: No configured models uses active model
- **WHEN** neither override nor fallback models are configured and the session has an active model
- **THEN** the direct completion uses the active session model

#### Scenario: No model available
- **WHEN** no configured model resolves and no active session model exists
- **THEN** the result is `ok: false` with `fallbackReason: "no_model"`

#### Scenario: Missing authentication on a model tries the next
- **WHEN** request authentication for a model in the chain is unavailable (`no_auth`)
- **THEN** the next configured model is tried if one remains

#### Scenario: Caller abort stops the chain
- **WHEN** the caller's abort signal fires during the first model attempt
- **THEN** no further models are attempted and the result is `fallbackReason: "aborted"`

#### Scenario: Per-model timeout allows the next model
- **WHEN** the first model's attempt times out or returns aborted while the caller signal is still alive
- **THEN** the next model in the chain is attempted

#### Scenario: Silent model walks to a healthy fallback
- **WHEN** the primary model returns a clean stop with an empty response
- **THEN** the result is `ok: true, appliedCount: 0, fallbackReason: "empty_response"` only after configured fallback models have also been tried
- **AND** a healthy fallback's operations are applied

### Requirement: Direct completion result classification
The extension SHALL classify direct completion outcomes as success with applied operations, clean empty results, parse errors, provider errors, missing authentication, or aborts, and SHALL preserve provider error text.

#### Scenario: Clean empty response
- **WHEN** the provider stops cleanly (`stopReason: "stop"`) with no text in either channel, or with thinking output that contains no parsable operations object
- **THEN** the result is `ok: true, appliedCount: 0, fallbackReason: "empty_response"`

#### Scenario: Empty operations list
- **WHEN** the model output parses to an operations array of length 0
- **THEN** the result is `ok: true, appliedCount: 0, fallbackReason: "empty"` and the chain stops

#### Scenario: Parse error
- **WHEN** non-empty text-channel output cannot be parsed into operations, or thinking-channel output yields no parsable operations and the stop reason is not `stop` (for example `length` truncation)
- **THEN** the result is `ok: false, appliedCount: 0, fallbackReason: "parse_error"` and the next model is tried if available

#### Scenario: Operation application error
- **WHEN** parsed operations fail to apply (for example an atomic plan is rejected or a store operation fails)
- **THEN** the result is `ok: false, appliedCount: 0, fallbackReason: "provider_error"` carrying the apply error text
- **AND** the next fallback model is tried if available

#### Scenario: Provider error response
- **WHEN** the provider response has `stopReason: "error"`
- **THEN** it is treated as a provider error carrying the response's error message, not as a parse error

#### Scenario: Extension-registered provider on an old host
- **WHEN** completion fails with `No API provider registered for api` and the host cannot stream through its model registry
- **THEN** the error text includes a hint to upgrade Pi to 0.86.0 or later
- **AND** no upgrade hint is added when the host can stream through the registry

#### Scenario: Thinking-only provider misconfiguration notice
- **WHEN** a provider returns the entire answer in the thinking channel with an empty text channel
- **THEN** the extension logs a provider-misconfiguration notice including the model reference and `Ask your Pi to fix this as well.` at most once per process state
- **AND** a normal text-channel answer does not log that notice

### Requirement: Text-channel operation parsing
The extension SHALL parse review operations from text output by accepting only JSON objects carrying an `operations` array, falling through candidates that lack one, and validating operation fields.

#### Scenario: Nothing to save
- **WHEN** the text matches `nothing to save` case-insensitively and contains no `{`
- **THEN** parsing returns an empty operations array

#### Scenario: JSON forms accepted
- **WHEN** the text is a raw JSON object, a fenced JSON block, prose surrounding a JSON object, or chain-of-thought containing an earlier schema echo and a final operations object
- **THEN** the last valid object containing an `operations` array is parsed
- **AND** a fenced object without an `operations` array is declined so a later operations object is still found

#### Scenario: Invalid output
- **WHEN** no candidate object parses or none carries an `operations` array
- **THEN** parsing returns `null`

#### Scenario: Operation validation
- **WHEN** operations are parsed
- **THEN** only `action` values `add`, `replace`, `remove` and `target` values `memory`, `user`, `project`, `failure` are accepted
- **AND** optional `content`, `old_text`, `failure_reason`, and valid `category` values (`failure`, `correction`, `insight`, `preference`, `convention`, `tool-quirk`) are retained
- **AND** malformed entries are skipped

### Requirement: Thinking-channel recovery and trust rules
The extension SHALL prefer non-whitespace text content over thinking content, else recover operations from non-redacted thinking blocks, and SHALL apply draft-grade trust rules to thinking-sourced operations.

#### Scenario: Text preferred over thinking
- **WHEN** content contains both a text block and a thinking block
- **THEN** only the text block is parsed, so unparseable text is a parse error even if thinking contains valid operations

#### Scenario: Whitespace-only text falls back to thinking
- **WHEN** text blocks are whitespace-only and a thinking block contains valid operations
- **THEN** the thinking block is parsed

#### Scenario: Redacted thinking skipped
- **WHEN** content contains a redacted thinking block alongside or instead of clear thinking blocks
- **THEN** redacted blocks are skipped, and a redacted-only clean stop yields `empty_response` rather than `parse_error`

#### Scenario: Non-trailing candidate applies only adds
- **WHEN** the winning thinking operations object is followed by additional non-whitespace text
- **THEN** only `add` operations from that object are applied and `replace`/`remove` operations are dropped

#### Scenario: Trailing candidate is authoritative
- **WHEN** the trailing thinking operations object is an empty operations array
- **THEN** the result is `empty` with no operations applied and earlier objects in the thinking channel are not used

#### Scenario: Unbalanced prose brace does not hide the answer
- **WHEN** thinking prose contains an unclosed `{` before a later valid operations object
- **THEN** the later object is still found and its operations are applied

#### Scenario: Truncated thinking text
- **WHEN** the response stop reason is `length` and no thinking operations parse
- **THEN** the result is `parse_error` so the fallback chain can continue

### Requirement: Direct request authentication and rotation
The extension SHALL resolve request authentication through the host model registry and SHALL retry once after an auth rejection only when refreshed request credentials actually differ.

#### Scenario: Credential requirements
- **WHEN** auth provides a non-empty API key or a non-empty credential header (`authorization`, `x-api-key`, or `cf-aig-authorization`)
- **THEN** the direct completion proceeds
- **AND** configured ambient credentials are accepted for providers with configured auth that do not use OAuth
- **AND** empty auth, User-Agent-only headers, null credential headers, or OAuth resolving to no credentials yield `fallbackReason: "no_auth"` without calling the completion

#### Scenario: Auth rejection classification
- **WHEN** an error message contains 401/403, unauthorized, forbidden, invalid API key, authentication failed, or expired/invalid/revoked token or key wording
- **THEN** it is classified as an auth rejection
- **AND** HTTP 500, 429, socket hang up, and context-length errors are not

#### Scenario: Rotated credentials are retried once
- **WHEN** a completion fails with an auth rejection and re-resolving auth yields a changed API key, header value, or env record
- **THEN** the completion is retried once with the refreshed credentials

#### Scenario: Unchanged credentials are not retried
- **WHEN** re-resolved request credentials are equal to the rejected credentials (including header-name casing differences with the same token value)
- **THEN** the model is not called a second time and the result is `provider_error`

#### Scenario: Second auth failure stops
- **WHEN** the retried completion also fails with an auth rejection
- **THEN** the result is `provider_error` without a third completion attempt

### Requirement: OpenCode session attribution headers
The extension SHALL add `x-opencode-session` and `x-opencode-client: pi` headers only for OpenCode models, using the current session id, without mutating the registry's header object or overwriting an existing session header.

#### Scenario: OpenCode scoping
- **WHEN** the model's provider is `opencode` or `opencode-go`, or its baseUrl host is `opencode.ai`
- **THEN** requests carry `x-opencode-session: <session id>` and `x-opencode-client: pi`

#### Scenario: Foreign providers untouched
- **WHEN** the model has a different provider and a different baseUrl host
- **THEN** neither OpenCode header is added

#### Scenario: Operator header preserved
- **WHEN** the registry headers already contain an `x-opencode-session` header with any casing
- **THEN** that header and header object are left untouched

#### Scenario: Session id unavailable
- **WHEN** the session id is empty or reading it throws
- **THEN** the completion still runs without the OpenCode headers

#### Scenario: Per-model header scoping in a chain
- **WHEN** a mixed-provider fallback chain alternates between a foreign provider and an OpenCode provider
- **THEN** the OpenCode headers are sent only to the OpenCode model's request

### Requirement: Direct completion request options
The extension SHALL pass request auth API key, headers, environment, and abort signal to direct completions, and SHALL include a reasoning setting only when the model supports reasoning and the effective thinking level is not `off`.

#### Scenario: Reasoning forwarded
- **WHEN** a reasoning-capable model is called with thinking `minimal`
- **THEN** the request options include reasoning `minimal` along with apiKey, headers, env, and signal

#### Scenario: Reasoning omitted
- **WHEN** thinking is `off` or the model does not support reasoning
- **THEN** the reasoning option is omitted

#### Scenario: Model override defaults thinking to off
- **WHEN** `llmModelOverride` is set without `llmThinkingOverride`
- **THEN** the effective thinking level is `off`

### Requirement: Applying review operations
The extension SHALL apply validated review operations to the appropriate memory stores, skipping invalid or unavailable targets, and SHALL stop applying on abort.

#### Scenario: Add, replace, and remove operations
- **WHEN** operations target `memory`, `user`, or an available project store with valid content/deltas
- **THEN** `add` calls the store add operation, `replace` requires both `old_text` and non-blank `content`, and `remove` requires `old_text`
- **AND** successful operations increment `appliedCount` while invalid or failed operations increment `skippedCount`

#### Scenario: Project target unavailable
- **WHEN** an operation targets `project` and no project store exists
- **THEN** it is skipped without calling the global store

#### Scenario: Failure target
- **WHEN** an operation adds a failure target
- **THEN** it is stored as a failure using `category` (default `failure`), optional `failure_reason`, and the current project name as project attribution

#### Scenario: Abort stops remaining operations
- **WHEN** the abort signal is already aborted before applying
- **THEN** no operations are applied, every operation is counted as skipped, and the result has `aborted: true` and `appliedCount: 0`
- **AND** an abort mid-list stops further operations and skips the remaining ones

#### Scenario: Atomic plan validation and shrink
- **WHEN** an atomic shrink plan is requested
- **THEN** an empty plan, mixed or missing target, target differing from the expected target, or unavailable project store is rejected with an explanatory error and zero applied operations
- **AND** a plan is rejected without mutation when the resulting total length would not be smaller than the current total, or when a replacement would discard sibling facts in a multi-sentence or multi-line entry
- **AND** a valid atomic plan applies all operations as one atomic mutation, rolling back entirely on failure and reporting `appliedCount` equal to the plan length only on success

### Requirement: Child prompt file and cancellation mechanism
The extension SHALL pass child prompts through a mode-0600 temporary file referenced as `@<path>` rather than embedding prompt content in argv, clean up the temporary directory after execution, and request cancellation through a cancellation file polled by the watchdog.

#### Scenario: Prompt hidden from argv
- **WHEN** a child prompt is executed
- **THEN** the prompt is written to a temporary file with permissions 0600 and the last child argument is `@<file path>`
- **AND** no child argument contains the prompt text

#### Scenario: Temporary files removed
- **WHEN** child execution returns or throws
- **THEN** the temporary prompt directory is removed
- **AND** failure to clean up does not replace a successful child result

#### Scenario: Cancellation file
- **WHEN** the execution signal aborts before or during the child run
- **THEN** a `cancel` file is created in the prompt's temporary directory and the signal is not forwarded to `pi.exec`
- **AND** the temporary directory is removed after the child finishes

#### Scenario: Forwarded cwd and outer timeout
- **WHEN** a child prompt runs with a cwd and timeout of 30,000 ms
- **THEN** `pi.exec` receives that cwd and a timeout of 35,000 ms

### Requirement: Child process invocation arguments
The extension SHALL launch child `pi` sessions with `-p --no-session`, isolate extensions from settings via `--no-extensions`, load only trusted extension paths, restrict tools to memory write tools, and forward model and thinking overrides.

#### Scenario: Base invocation
- **WHEN** a child prompt is launched with no LLM overrides
- **THEN** argv starts with `-p --no-session`, includes `--no-extensions`, includes `-e` for the extension's own entry point if present and for each configured or detected extension source, then `--tools memory_add,memory_replace,memory_remove`, `--exclude-tools mcp__*`, and finally the `@<prompt path>` reference
- **AND** the tool allowlist and exclusion flags appear exactly once on every argv shape, including retries

#### Scenario: Model and thinking arguments
- **WHEN** `llmModelOverride` is set, or a valid active session model exists, or `llmThinkingOverride` is set
- **THEN** `--model <override>` is preferred over `<provider>/<id>` from the active model and `--thinking <level>` is included
- **AND** a model override without a thinking override adds `--thinking off`

#### Scenario: Configured extension sources
- **WHEN** `childExtensionPaths` contains paths, duplicates, `~` paths, relative paths, git sources, npm sources, or the extension's own path
- **THEN** duplicates and blank entries are dropped while each remaining source is passed via `-e` once in order
- **AND** inherited parent `-e`/`--extension` arguments are not forwarded into the child

#### Scenario: Unrelated settings extensions excluded
- **WHEN** the parent process was started with an unrelated extension argument
- **THEN** neither the primary child attempt nor an override-retry attempt includes that unrelated extension

### Requirement: Provider-auth adapter discovery
The extension SHALL detect sibling provider-auth-adapter packages and add their declared extension entry points to child invocations so subscription billing headers remain available under `--no-extensions`.

#### Scenario: Package naming and manifest
- **WHEN** a sibling package name matches the `oauth-adapter` or `auth-adapter` suffix convention (optionally scoped one level under `@scope`) or is an exact allowlisted package (`pi-claude-auth` or `@gotgenes/pi-anthropic-auth`)
- **THEN** its `package.json` `pi.extensions` entries that resolve to existing files are discovered and passed to children via `-e`

#### Scenario: Non-matching or invalid packages ignored
- **WHEN** a package does not match the naming convention or allowlist, lacks `package.json`, lacks `pi.extensions`, or declares missing files
- **THEN** no extension entry is added for it

### Requirement: Cross-platform child launch resolution
The extension SHALL launch children as `pi` on non-Windows platforms and SHALL resolve a directly executable Node + Pi CLI invocation on Windows, erroring when none can be found.

#### Scenario: Non-Windows
- **WHEN** the platform is not `win32`
- **THEN** the invocation command is `pi` with the prompt arguments unchanged

#### Scenario: Windows CLI resolution
- **WHEN** the platform is `win32` and a Pi CLI JavaScript path is known or discoverable from argv or PATH shims
- **THEN** the invocation runs the Node `execPath` with the `cli.js` path followed by the prompt arguments
- **AND** an unresolvable Windows invocation throws an error

### Requirement: Child override-failure retry
The extension SHALL retry a child execution once without model and thinking overrides only for callers that opt into override-failure retries (consolidation). Background review, session flush, and correction child executions SHALL never retry.

#### Scenario: Model-resolution failure triggers retry
- **WHEN** an override-retry-enabled child request has LLM overrides configured and its first attempt fails with stderr/stdout/error containing both a `model|provider|thinking` subject and a resolution failure word such as `not found`, `unknown`, `invalid`, `unsupported`, or `unavailable`
- **THEN** a second attempt runs once with configured model and thinking overrides removed, keeping the active session model if present

#### Scenario: Review, flush, and correction children never retry
- **WHEN** a background review, session flush, or correction child fails with model-resolution wording
- **THEN** no retry attempt occurs and the original result or error is returned

#### Scenario: Non-resolution failures not retried
- **WHEN** an override-retry-enabled child fails for an unrelated reason, the child exits with code 0, or no LLM overrides are configured
- **THEN** no retry attempt occurs and the original result or error is returned

#### Scenario: Retry keeps extension and tool flags
- **WHEN** the retry runs
- **THEN** it uses the same trusted extension sources, memory-only tool allowlist, `--no-extensions`, cwd, timeout, and prompt file as the primary attempt

### Requirement: Child process watchdog lifecycle
The extension SHALL run child `pi` processes behind a Node watchdog process that enforces the timeout, polls for cancellation, terminates the entire process tree, forwards signals, and maps termination outcomes to exit codes.

#### Scenario: Watchdog invocation validation
- **WHEN** the watchdog is started without a positive finite timeout, a cancellation path, or a command
- **THEN** it writes `pi-hermes-memory watchdog: invalid invocation` to stderr and exits with code 2

#### Scenario: Child environment marker
- **WHEN** the watchdog spawns the child
- **THEN** the child environment contains `PI_HERMES_MEMORY_CHILD=1` and stdin is ignored while stdout and stderr are forwarded
- **AND** the extension treats processes with `PI_HERMES_MEMORY_CHILD=1` as memory children and omits the interactive memory policy from their prompt context

#### Scenario: Timeout termination
- **WHEN** the child exceeds the watchdog timeout
- **THEN** the watchdog writes a timeout message to stderr, sends SIGTERM to the child's process tree, sends SIGKILL after 500 ms if needed (or uses `taskkill /pid <pid> /T /F` on Windows), and exits with code 124
- **AND** descendants of the child are terminated as well

#### Scenario: Cancellation polling
- **WHEN** the cancellation file exists while the watchdog is running
- **THEN** the watchdog writes a cancellation message to stderr, terminates the process tree, and exits with code 143
- **AND** the cancellation path is polled every 25 ms when it is not `-`

#### Scenario: Signal forwarding and close mapping
- **WHEN** the watchdog receives SIGTERM or SIGINT
- **THEN** it terminates the child process tree
- **AND** on child close the watchdog exits 124 on timeout, 143 on cancellation or SIGTERM termination, otherwise the child's numeric code, or 1 for non-SIGTERM signals
- **AND** on spawn error it exits 124 if timed out, 143 if cancelled, otherwise 127

### Requirement: Review completion timeout on both transports
The extension SHALL bound each background-review completion on both the direct and subprocess transports by the resolved `reviewCompletionTimeoutMs` value, one completion per transport rather than the whole review, while keeping the 5,000 ms subprocess watchdog exit grace.

#### Scenario: Configured timeout applies to both transports
- **WHEN** `reviewCompletionTimeoutMs` is an in-range integer and the direct review fails into the subprocess fallback
- **THEN** the direct completion budget uses that value and the subprocess watchdog uses it too

#### Scenario: Unset timeout uses the default on the direct transport
- **WHEN** `reviewCompletionTimeoutMs` is unset and a direct review runs
- **THEN** the direct completion budget is 120000 ms

#### Scenario: Configured subprocess timeout keeps watchdog grace
- **WHEN** the subprocess watchdog launches a review child with a configured timeout
- **THEN** the outer `pi.exec` timeout is the configured value plus 5,000 ms

### Requirement: Review prompts include scoped failure memories
Both background review transports SHALL include an existing failure memories section containing global failure entries and entries scoped to the active project, excluding entries from other projects. With no active project, only global entries SHALL appear, and an empty failure store SHALL add no section.

#### Scenario: Both transports include failure entries
- **WHEN** a background review runs through the direct transport and another runs through the subprocess transport with failure entries present
- **THEN** both prompts contain the existing failure memories section with the entries

#### Scenario: Failure entries stay scoped to global and active project
- **WHEN** the failure store has global entries, entries for the active project, and entries for another project and a review prompt is built
- **THEN** the prompt includes the global and active-project entries and excludes the other project's entries

#### Scenario: Empty failure store adds no section
- **WHEN** the failure store has no entries
- **THEN** both review prompts contain no existing failure memories section

### Requirement: Review failure memories fit a whole-entry recent-first budget
The existing failure memories section SHALL select whole entries within a 2,000-character budget, preferring the most recent entries first and omitting any entry that would exceed the remaining budget without truncating it.

#### Scenario: Budget keeps the newest whole entries
- **WHEN** eligible failure entries together exceed 2,000 characters and one entry is larger than the whole budget
- **THEN** the section contains the newest entries that fit whole in newest-first order and omits the oversized entry and any entry that no longer fits

### Requirement: Review failure memories are scanned, fenced, and fresh
Failure entries SHALL be read from disk before each review and fall back to cached entries when that read fails. The read SHALL NOT change cached store state or the frozen system-prompt snapshot. Entries SHALL pass content scanning before injection and be wrapped in `memory-context` fencing with the persistent-memory notice.

#### Scenario: Unsafe entries are omitted and safe entries are fenced
- **WHEN** the failure store contains an entry matching a blocked content-scan pattern and a safe entry
- **THEN** both review prompts contain the safe entry inside a `memory-context` fence and omit the blocked entry

#### Scenario: Another writer's failure appears without unfreezing the snapshot
- **WHEN** a second store instance writes a failure after the parent store loaded and a review prompt is then built from the parent store
- **THEN** the review prompt includes that failure and the parent store's rendered system-prompt snapshot is unchanged

#### Scenario: Disk read failure falls back to cached failures
- **WHEN** reading failure entries from disk fails and cached failure entries exist
- **THEN** the review prompt includes the cached entries
