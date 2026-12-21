## MODIFIED Requirements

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

## ADDED Requirements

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
