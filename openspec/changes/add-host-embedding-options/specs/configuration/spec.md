## ADDED Requirements

### Requirement: Host configuration overrides
When the factory receives `config`, the extension SHALL apply each provided key over the configuration file with the same validation, normalization, and startup warnings as the same key in the file. Defaults apply first, then the file, then host `config`. An invalid or `undefined` host value SHALL keep the file's value, and unknown host keys SHALL be ignored.

#### Scenario: Host value overrides the file
- **WHEN** the file sets `reviewEnabled` to `true` and host `config` sets it to `false`
- **THEN** `reviewEnabled` is `false`

#### Scenario: Host paths are normalized like file paths
- **WHEN** host `config` sets `memoryDir` to `~/hermes-memory`
- **THEN** the memory directory is `hermes-memory` under the user's home directory, the same as for that value in the file

#### Scenario: Invalid host value keeps the file value
- **WHEN** the file sets `reviewTransport` to `subprocess` and host `config` sets it to an unrecognized string
- **THEN** the effective transport is `subprocess`

#### Scenario: Host value gets the file's warning
- **WHEN** host `config` sets `reviewCompletionTimeoutMs` to 900000
- **THEN** the effective value is 600000 and exactly one startup warning names the configured value and the bound

#### Scenario: Undefined host value is skipped
- **WHEN** the file sets `correctionDetection` to `false` and host `config` has `correctionDetection: undefined`
- **THEN** `correctionDetection` is `false`

### Requirement: Host fallback model list replaces the file list
A host `llmFallbackModels`, or the fallback tail of an array-form host `llmModelOverride`, SHALL replace the file's fallback model list instead of extending it. When host `config` sets neither, the file's list SHALL stay unchanged.

#### Scenario: Host list replaces the file list
- **WHEN** the file sets `llmFallbackModels` to `["file/a", "file/b"]` and host `config` sets it to `["host/x"]`
- **THEN** the fallback model list is `["host/x"]`

#### Scenario: File list stays without a host list
- **WHEN** the file sets `llmFallbackModels` to `["file/a"]` and host `config` sets only `llmModelOverride` to `host/x`
- **THEN** the primary model is `host/x` and the fallback model list is `["file/a"]`

### Requirement: Subprocess fallback setting
The extension SHALL default `subprocessFallback` to `true` and accept only boolean values, from the file or from host `config`. Other values SHALL be ignored.

#### Scenario: Default keeps the fallback
- **WHEN** neither the file nor host `config` sets `subprocessFallback`
- **THEN** `subprocessFallback` is `true`

#### Scenario: Boolean value is accepted
- **WHEN** the file or host `config` sets `subprocessFallback` to `false`
- **THEN** `subprocessFallback` is `false`

#### Scenario: Non-boolean value is ignored
- **WHEN** the file sets `subprocessFallback` to the string `"no"`
- **THEN** `subprocessFallback` is `true`
