# configuration Specification

## Purpose
Loads extension settings from the agent-root JSON config file, applies defaults, validates each known key, and normalizes directory settings so every later feature observes one predictable configuration object.

## Requirements

### Requirement: Configuration file location and loading
The extension SHALL read its configuration from `hermes-memory-config.json` under the agent root, where the agent root is the resolved `PI_CODING_AGENT_DIR` environment variable or `~/.pi/agent` when unset or blank. Missing, empty, malformed, or unreadable files SHALL fall back to the complete default configuration, and partial files SHALL override only the keys they provide while unknown keys are ignored.

#### Scenario: Missing config file returns defaults
- **WHEN** no configuration file exists at the configured path
- **THEN** loading succeeds with the default configuration

#### Scenario: Malformed or empty config file returns defaults
- **WHEN** the configuration file is empty or contains invalid JSON
- **THEN** loading falls back to all default values without throwing

#### Scenario: Partial config overrides only provided keys
- **WHEN** the configuration file sets only `reviewEnabled` to `false`
- **THEN** `reviewEnabled` is `false` and every other key keeps its default value

#### Scenario: Unknown keys are ignored
- **WHEN** the configuration file contains keys not defined by the extension
- **THEN** those keys are ignored and known keys still load normally

### Requirement: Agent root and home expansion
The extension SHALL resolve the agent root from `PI_CODING_AGENT_DIR` after trimming, expanding a leading `~` or `~/` against the user home directory, and resolving to an absolute path; when the variable is unset or whitespace-only it SHALL use `~/.pi/agent`. The resolved agent root SHALL remain fixed for the lifetime of the loaded extension process.

#### Scenario: Environment override takes precedence
- **WHEN** `PI_CODING_AGENT_DIR` is set to `/tmp/pi-agent-dir`
- **THEN** the agent root resolves to `/tmp/pi-agent-dir`

#### Scenario: Unset or blank environment falls back
- **WHEN** `PI_CODING_AGENT_DIR` is unset or contains only whitespace
- **THEN** the agent root is `<home>/.pi/agent`

#### Scenario: Home-relative environment value is expanded
- **WHEN** `PI_CODING_AGENT_DIR` is `~/custom-pi-agent`
- **THEN** the agent root is `<home>/custom-pi-agent`

### Requirement: Core mode and policy defaults
The extension SHALL default `lazyInitialization` to `false`, `memoryMode` to `policy-only`, `memoryPolicyStyle` to `full`, `memoryPolicyCustomText` to unset, `standingInstructionsEnabled` to `true`, and `skillsEnabled` to `true`. It SHALL accept only `policy-only` or `legacy-inject` for `memoryMode`, only `full`, `compact`, `custom`, or `none` for `memoryPolicyStyle`, and only a JSON string for `memoryPolicyCustomText`; other values SHALL be ignored while keeping the default or unset state.

#### Scenario: Invalid memory mode is ignored
- **WHEN** `memoryMode` is set to an unknown string
- **THEN** the effective mode remains `policy-only`

#### Scenario: All policy styles are accepted
- **WHEN** `memoryPolicyStyle` is set to `full`, `compact`, `custom`, or `none`
- **THEN** that exact style is used

#### Scenario: Invalid policy style is ignored
- **WHEN** `memoryPolicyStyle` is set to an unrecognized string
- **THEN** the effective style remains `full`

#### Scenario: Non-string custom policy text is ignored
- **WHEN** `memoryPolicyCustomText` is a number instead of a string
- **THEN** `memoryPolicyCustomText` remains unset

### Requirement: Strict boolean settings
The extension SHALL accept boolean overrides only when the JSON value is literally `true` or `false` for `lazyInitialization`, `reviewEnabled`, `flushOnCompact`, `flushOnShutdown`, `correctionDetection`, `consolidationChunking`, `usageHitTrackingEnabled`, `consolidationUsageSignals`, `autoConsolidationWarnOnFailure`, `failureInjectionEnabled`, `standingInstructionsEnabled`, `skillsEnabled`, and `quickCheckOnOpen`. Non-boolean values SHALL be ignored and the default retained.

#### Scenario: Non-boolean lazy initialization is ignored
- **WHEN** `lazyInitialization` is a string, number, or null
- **THEN** the effective value stays `false`

#### Scenario: Non-boolean skills switch is ignored
- **WHEN** `skillsEnabled` is `"false"`, `0`, or null
- **THEN** the effective value stays `true`

#### Scenario: Non-boolean quick-check switch is ignored
- **WHEN** `quickCheckOnOpen` is `"false"`
- **THEN** the effective value stays `true`

### Requirement: Lazy initialization applicability
The extension SHALL apply lazy initialization only when `lazyInitialization` is `true` and `memoryMode` is `policy-only`; in `legacy-inject` mode eager startup loading SHALL be preserved regardless of the flag.

#### Scenario: Legacy-inject ignores lazy flag
- **WHEN** `memoryMode` is `legacy-inject` and `lazyInitialization` is `true`
- **THEN** startup memory loading remains eager

#### Scenario: Policy-only honors lazy flag
- **WHEN** `memoryMode` is `policy-only` and `lazyInitialization` is `true`
- **THEN** memory initialization is deferred until first use

### Requirement: Character limits and scheduling numbers
The extension SHALL default `memoryCharLimit`, `userCharLimit`, and `projectCharLimit` to `5000`, `nudgeInterval` to `10`, `nudgeToolCalls` to `15`, and `flushMinTurns` to `6`. Each of these keys SHALL accept a JSON number verbatim and SHALL ignore non-numeric values, retaining the default.

#### Scenario: Numeric limits override defaults
- **WHEN** `memoryCharLimit` is `3000` and `nudgeInterval` is `15`
- **THEN** the effective values are `3000` and `15` while `userCharLimit` remains `5000`

### Requirement: Recent-message windows
The extension SHALL default `reviewRecentMessages` and `flushRecentMessages` to `0` (meaning all messages), and SHALL accept only finite non-negative numbers for either key; negative, non-finite, or non-numeric values SHALL be ignored and the default `0` retained.

#### Scenario: Valid windows load independently
- **WHEN** `reviewRecentMessages` is `12` and `flushRecentMessages` is `34`
- **THEN** the effective values are `12` and `34`

#### Scenario: Invalid windows are ignored
- **WHEN** `reviewRecentMessages` is `-1` and `flushRecentMessages` is `"5"`
- **THEN** both fall back to `0`

### Requirement: Overflow grace period
The extension SHALL default `overflowGraceMs` to `180000` and SHALL accept only finite non-negative numbers; invalid values SHALL leave the default in place.

#### Scenario: Grace period accepts zero
- **WHEN** `overflowGraceMs` is `0`
- **THEN** the effective grace period is `0`

#### Scenario: Negative grace period is ignored
- **WHEN** `overflowGraceMs` is `-100`
- **THEN** the effective grace period remains `180000`

### Requirement: Consolidation timeout and warnings
The extension SHALL default `consolidationTimeoutMs` to `180000`, honor any configured numeric value verbatim including values below the default, and emit a warning at startup when the configured value is below `180000` ms. Non-numeric values SHALL be ignored.

#### Scenario: Higher timeout is honored without warning
- **WHEN** `consolidationTimeoutMs` is `300000`
- **THEN** the effective value is `300000` and no warning is emitted

#### Scenario: Lower timeout is honored with one warning
- **WHEN** `consolidationTimeoutMs` is `60000`
- **THEN** the effective value is `60000` and exactly one warning mentions `60000ms` below the `180000ms` default

### Requirement: Compact flush timeout and disable sentinel
The extension SHALL default `flushCompactTimeoutMs` to `60000` and honor finite numeric values verbatim. A positive value below `60000` SHALL emit one warning, while `0` or a negative value SHALL silently disable the compact flush without a too-low warning. Non-finite or non-numeric values SHALL be ignored with the default retained and no warning.

#### Scenario: Lower positive timeout warns
- **WHEN** `flushCompactTimeoutMs` is `30000`
- **THEN** the effective value is `30000` and one warning mentions `30000ms` below the `60000ms` default

#### Scenario: Zero disables compact flush silently
- **WHEN** `flushCompactTimeoutMs` is `0`
- **THEN** the effective value is `0` and no warning is emitted

#### Scenario: Non-finite timeout falls back to default
- **WHEN** `flushCompactTimeoutMs` is a non-finite JSON number such as `1e999`
- **THEN** the effective value is `60000` and no warning is emitted

### Requirement: Overflow strategy and legacy alias
The extension SHALL default `memoryOverflowStrategy` to `auto-consolidate` and `autoConsolidate` to `true`. A valid `memoryOverflowStrategy` of `auto-consolidate`, `reject`, or `fifo-evict` SHALL take precedence and set `autoConsolidate` to `true` only for `auto-consolidate`. When no valid strategy is configured but `autoConsolidate` is a boolean, the extension SHALL map `true` to `auto-consolidate` and `false` to `reject`. Invalid values SHALL be ignored.

#### Scenario: Valid strategy overrides legacy boolean
- **WHEN** `autoConsolidate` is `true` and `memoryOverflowStrategy` is `fifo-evict`
- **THEN** the effective strategy is `fifo-evict` and `autoConsolidate` is `false`

#### Scenario: Legacy boolean maps when strategy is absent
- **WHEN** only `autoConsolidate` is `false`
- **THEN** the effective strategy is `reject`

#### Scenario: Invalid strategy falls back to defaults
- **WHEN** `memoryOverflowStrategy` is an unrecognized string and no legacy boolean is set
- **THEN** the effective strategy is `auto-consolidate` and `autoConsolidate` is `true`

### Requirement: Consolidation chunking settings
The extension SHALL default `consolidationChunking` to `false` and `consolidationChunkChars` to `4000`. `consolidationChunkChars` SHALL be accepted only when it is a finite number of at least `500`; smaller, non-finite, or non-numeric values SHALL fall back to `4000`.

#### Scenario: Valid chunk size overrides default
- **WHEN** `consolidationChunkChars` is `6000`
- **THEN** the effective value is `6000`

#### Scenario: Below-floor chunk size falls back
- **WHEN** `consolidationChunkChars` is `100`
- **THEN** the effective value is `4000`

### Requirement: Usage tracking switches
The extension SHALL default both `usageHitTrackingEnabled` and `consolidationUsageSignals` to `true`, accept boolean `false` to disable either, and ignore non-boolean values.

#### Scenario: Both switches can be disabled
- **WHEN** `usageHitTrackingEnabled` is `false` and `consolidationUsageSignals` is `false`
- **THEN** both effective values are `false`

#### Scenario: Non-boolean switch values are ignored
- **WHEN** `usageHitTrackingEnabled` is `"yes"` and `consolidationUsageSignals` is `1`
- **THEN** both effective values remain `true`

### Requirement: Failure injection settings
The extension SHALL default `failureInjectionEnabled` to `true`, `failureInjectionMaxAgeDays` to `7`, and `failureInjectionMaxEntries` to `5`. Numeric max-age and max-entry values SHALL be accepted verbatim; non-numeric values SHALL be ignored, and `failureInjectionEnabled` SHALL require a boolean.

#### Scenario: Failure injection overrides load
- **WHEN** `failureInjectionEnabled` is `false`, `failureInjectionMaxAgeDays` is `30`, and `failureInjectionMaxEntries` is `2`
- **THEN** the effective values are `false`, `30`, and `2`

### Requirement: Review transport selection
The extension SHALL default `reviewTransport` to `direct` and accept only `direct` or `subprocess`; other values SHALL be ignored and leave `direct`.

#### Scenario: Valid transports are accepted
- **WHEN** `reviewTransport` is `direct` or `subprocess`
- **THEN** the configured transport is used

#### Scenario: Invalid transport falls back
- **WHEN** `reviewTransport` is an unrecognized string
- **THEN** the effective transport is `direct`

### Requirement: Session search settings
The extension SHALL default `sessionSearch` to `{ "variant": "legacy" }` and accept only `legacy` or `anchors` as the nested `variant` of a non-null object; invalid or missing variants SHALL fall back to `legacy`.

#### Scenario: Valid session search variant is accepted
- **WHEN** `sessionSearch` is `{ "variant": "anchors" }`
- **THEN** the effective session search is `{ "variant": "anchors" }`

#### Scenario: Invalid session search variant falls back
- **WHEN** `sessionSearch` has an unrecognized or invalid variant
- **THEN** the effective session search is `{ "variant": "legacy" }`

### Requirement: Session retention
The extension SHALL default `sessionRetentionDays` to `0` (pruning disabled) and accept only finite numbers greater than or equal to `0`; explicit `0` disables retention, and invalid values are ignored.

#### Scenario: Retention positive and zero values
- **WHEN** `sessionRetentionDays` is `45` then changed to `0`
- **THEN** the effective value is `45` and then `0`

#### Scenario: Invalid retention values are ignored
- **WHEN** `sessionRetentionDays` is negative or a string
- **THEN** the effective value remains `0`

### Requirement: Session index exclusion
The extension SHALL default `sessionIndexExclude` to an empty list and accept only a pure string array. Entries SHALL be trimmed, and blank entries, entries containing `/` or `\`, and `..` segments SHALL be dropped with one warning per load naming them. Non-array or mixed-type arrays SHALL fall back to an empty list.

#### Scenario: Exclude entries are trimmed and validated
- **WHEN** `sessionIndexExclude` is `[" 2ndBrain ", "../p", "表格优化"]`
- **THEN** the effective list is `["2ndBrain", "表格优化"]` and one warning names the rejected `../p` entry

#### Scenario: Invalid exclusion container falls back to empty
- **WHEN** `sessionIndexExclude` is a string, null, or an array containing a non-string
- **THEN** the effective list is empty

### Requirement: User message custom types
The extension SHALL default `userMessageCustomTypes` to an empty list and accept only a string array. Entries SHALL be checked for non-emptiness using their trimmed form, deduplicated, and sorted lexicographically; whitespace-only entries SHALL be dropped. Non-array or mixed-type arrays SHALL be ignored.

#### Scenario: Custom types are deduplicated and sorted
- **WHEN** `userMessageCustomTypes` is `["b.type", "  ", "a.type", "a.type"]`
- **THEN** the effective list is `["a.type", "b.type"]`

#### Scenario: Whitespace-only entries are dropped
- **WHEN** `userMessageCustomTypes` is `["   ", "\t"]`
- **THEN** the effective list is empty

### Requirement: Memory directory normalization
The extension SHALL normalize `memoryDir` by trimming, expanding `~`, normalizing absolute paths, and resolving relative paths against the agent root; blank or invalid values SHALL leave storage at the default `<agentRoot>/pi-hermes-memory`. A `memoryDir` that resolves to the legacy `<agentRoot>/memory` root SHALL also select the default `<agentRoot>/pi-hermes-memory` storage root and enable legacy-root migration.

#### Scenario: Home-relative memory directory expands
- **WHEN** `memoryDir` is `~/.pi/agent/pi-hermes-memory`
- **THEN** the effective memory directory is `<home>/.pi/agent/pi-hermes-memory`

#### Scenario: Relative memory directory resolves against agent root
- **WHEN** `memoryDir` is `custom-memory-root`
- **THEN** the effective memory directory is `<agentRoot>/custom-memory-root`

#### Scenario: Legacy memory directory alias selects the current root
- **WHEN** `memoryDir` resolves to `<agentRoot>/memory`
- **THEN** the effective storage root is `<agentRoot>/pi-hermes-memory` and legacy-root migration runs

### Requirement: Projects directory validation
The extension SHALL accept `projectsMemoryDir` only as a single safe directory name inside the agent root. Relative single segments and absolute paths under the agent root SHALL normalize to that segment; empty, multi-segment, parent-traversal, or outside-root values SHALL be ignored and keep `projects-memory`.

#### Scenario: Safe projects directory normalizes
- **WHEN** `projectsMemoryDir` is an absolute path equal to `<agentRoot>/team-projects` with surrounding whitespace
- **THEN** the effective value is `team-projects`

#### Scenario: Unsafe projects directories are ignored
- **WHEN** `projectsMemoryDir` is `../escape` or `team/projects-memory`
- **THEN** the effective value remains `projects-memory`

### Requirement: LLM thinking override
The extension SHALL leave `llmThinkingOverride` unset by default and accept only `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; other values SHALL be ignored.

#### Scenario: Valid thinking levels are accepted
- **WHEN** `llmThinkingOverride` is any of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`
- **THEN** that level is used

#### Scenario: Invalid thinking level is ignored
- **WHEN** `llmThinkingOverride` is `ultra`
- **THEN** `llmThinkingOverride` remains unset

### Requirement: LLM model override
The extension SHALL leave `llmModelOverride` unset by default. A non-blank string SHALL be trimmed; an array form SHALL use its first non-blank entry as primary and the remaining non-blank entries, in order, as the fallback tail.

#### Scenario: Array-form override splits primary and fallbacks
- **WHEN** `llmModelOverride` is `["p1/m1", "p2/m2"]`
- **THEN** the primary is `p1/m1` and the fallback tail is `["p2/m2"]`

#### Scenario: Blank string override is ignored
- **WHEN** `llmModelOverride` is whitespace only
- **THEN** `llmModelOverride` remains unset

### Requirement: LLM fallback model lists
The extension SHALL leave `llmFallbackModels` unset by default. `llmFallbackModels` and the aliases `llmModelFallbacks` and `fallbackModels` SHALL be trimmed and filtered for blanks; when at least one entry remains, it SHALL merge with the existing fallback tail and deduplicate the combined chain preserving first occurrence.

#### Scenario: Explicit fallback list deduplicates the combined chain
- **WHEN** `llmModelOverride` is `["p1/m1", "p2/m2", "p2/m2"]` and `llmFallbackModels` is `["p2/m2", "p3/m3"]`
- **THEN** the primary is `p1/m1` and the fallback chain is `["p2/m2", "p3/m3"]`

### Requirement: Child extension path allowlist
The extension SHALL leave `childExtensionPaths` unset by default, accept only a string array, trim each entry, drop blanks, and deduplicate entries; the setting SHALL be stored only when at least one non-blank path remains.

#### Scenario: Paths are trimmed and deduplicated
- **WHEN** `childExtensionPaths` is `[" /tmp/auth-adapter.ts ", "/tmp/auth-adapter.ts", "/tmp/other-adapter.ts"]`
- **THEN** the effective list is `["/tmp/auth-adapter.ts", "/tmp/other-adapter.ts"]`

#### Scenario: Mixed-type path arrays are ignored
- **WHEN** `childExtensionPaths` contains a non-string item
- **THEN** `childExtensionPaths` remains unset

### Requirement: Correction pattern overrides
The extension SHALL leave `correctionStrongPatterns`, `correctionWeakPatterns`, `correctionNegativePatterns`, and `correctionDirectiveWords` unset by default, and accept any string array including an empty array as an explicit override; non-array or mixed-type values SHALL be ignored.

#### Scenario: Empty override array is preserved
- **WHEN** `correctionWeakPatterns` is `[]`
- **THEN** the effective value is an empty array rather than the default patterns

#### Scenario: Mixed-type pattern arrays are ignored
- **WHEN** any correction pattern key is not a pure string array
- **THEN** that key remains unset

### Requirement: Project skills location
The extension SHALL default `projectSkillsLocation` to `home` and accept only `home` or `repo`; other values, including case variants and paths, SHALL be ignored and leave `home`.

#### Scenario: Both locations are accepted
- **WHEN** `projectSkillsLocation` is `home` or `repo`
- **THEN** that location is used

#### Scenario: Invalid location falls back to home
- **WHEN** `projectSkillsLocation` is `Repo`, `repository`, blank, null, or a path
- **THEN** the effective value remains `home`

### Requirement: Review completion timeout validation
The extension SHALL default `reviewCompletionTimeoutMs` to 120000 and accept only integer values from 1000 to 600000. Integers below 1000 or above 600000 SHALL clamp to the nearest bound with one startup warning; non-integer, non-finite, or non-numeric values SHALL fall back to 120000 with one startup warning.

#### Scenario: Default review completion timeout
- **WHEN** `reviewCompletionTimeoutMs` is omitted from the config file
- **THEN** the effective value is 120000 and no warning is emitted

#### Scenario: Valid review completion timeout values
- **WHEN** `reviewCompletionTimeoutMs` is an integer from 1000 to 600000 such as 1000, 300000, or 600000
- **THEN** that exact value is used and no warning is emitted

#### Scenario: Out-of-range review completion timeout clamps
- **WHEN** `reviewCompletionTimeoutMs` is 900000 or 500
- **THEN** the effective value is clamped to 600000 or 1000 respectively and exactly one warning names the configured value and the bound

#### Scenario: Invalid review completion timeout falls back
- **WHEN** `reviewCompletionTimeoutMs` is a non-integer such as 1500.5, non-finite such as 1e999, or a non-number such as `"300000"`
- **THEN** the effective value is 120000 and exactly one warning names the invalid value and the default
