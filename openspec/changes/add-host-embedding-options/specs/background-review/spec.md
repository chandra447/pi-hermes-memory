## ADDED Requirements

### Requirement: Host model selection for direct completions
When the host supplies `model`, each direct completion of review, flush, correction save, and consolidation SHALL call it once before its first request and SHALL use only the returned model, ignoring `llmModelOverride` and `llmFallbackModels`. An `undefined` result or a throw SHALL end that completion with `no_model` without using the active session model. This takes precedence over the model chain requirement.

#### Scenario: Host model replaces the configured chain
- **WHEN** the host `model` returns model `h1` and `llmModelOverride` is `p1/m1`
- **THEN** the direct completion sends its request to `h1` only and never to `m1`

#### Scenario: Host model is chosen per completion
- **WHEN** the host `model` returns `h1` for one review and `h2` for the next
- **THEN** the first review uses `h1` and the second uses `h2`

#### Scenario: No host model skips the completion
- **WHEN** the host `model` returns `undefined` and the session has an active model
- **THEN** no request is sent and the result is `ok: false` with `fallbackReason: "no_model"`

#### Scenario: Throwing host model skips the completion
- **WHEN** the host `model` throws an error
- **THEN** no request is sent, the result is `ok: false` with `fallbackReason: "no_model"` and the error message, and the extension keeps running

#### Scenario: Cancelled completion does not ask the host
- **WHEN** the completion's signal is already aborted when the completion starts
- **THEN** the host `model` is not called and the result reports `aborted`

#### Scenario: Thinking default with a host model
- **WHEN** the host supplies `model` and `llmThinkingOverride` is unset
- **THEN** the request uses thinking `off`, as it does when only a model override is configured

### Requirement: Review without subprocess fallback
When `subprocessFallback` is `false` and the transport is `direct`, a direct review that fails or throws SHALL start no subprocess review and SHALL log one warning naming the review, the direct failure reason, and `subprocessFallback`. `empty` and `aborted` results and a cancelled session SHALL stay silent. This takes precedence over the review fallback requirement.

#### Scenario: Failed direct review is not retried in a child
- **WHEN** `subprocessFallback` is `false` and the direct review returns `ok: false` with `fallbackReason: "provider_error"`
- **THEN** no subprocess review starts and one warning names the failure reason and `subprocessFallback`

#### Scenario: Aborted direct review stays silent
- **WHEN** `subprocessFallback` is `false` and the direct review returns `fallbackReason: "aborted"`
- **THEN** no subprocess review starts and no warning is logged

#### Scenario: Forced subprocess transport is unaffected
- **WHEN** `subprocessFallback` is `false` and `reviewTransport` is `subprocess`
- **THEN** the review runs in a child process as before
