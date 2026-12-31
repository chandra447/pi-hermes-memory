# prompt-injection Specification

## Purpose
Defines what the extension injects into the agent's system prompt in each memory mode, the order and format of injected blocks, their budgets, and how the content is attached to the host prompt lifecycle.

## Requirements

### Requirement: Memory mode and policy style defaults
The extension SHALL default `memoryMode` to `policy-only` and `memoryPolicyStyle` to `full`; it SHALL accept only `policy-only` and `legacy-inject` for `memoryMode` and only `full`, `compact`, `custom`, and `none` for `memoryPolicyStyle`, ignoring invalid values.

#### Scenario: Defaults apply with no configuration
- **WHEN** no configuration file exists
- **THEN** `memoryMode` is `policy-only` and `memoryPolicyStyle` is `full`

#### Scenario: Invalid mode or style is ignored
- **WHEN** the config sets `memoryMode` to an unsupported value or `memoryPolicyStyle` to an unsupported value
- **THEN** the invalid value is ignored and the default is used

### Requirement: Policy-only mode injects only policy and standing instructions
The extension SHALL inject, in `policy-only` mode, only the selected memory policy text and any pinned standing instructions; it SHALL NOT inject stored MEMORY, USER, project, or failure memory blocks.

#### Scenario: Stored memories stay out of policy-only prompt
- **WHEN** memory and project stores contain entries and `memoryMode` is `policy-only`
- **THEN** the injected prompt contains the memory policy and does not contain the stored memory or project blocks

#### Scenario: Policy style none produces no injection when no rules are pinned
- **WHEN** `memoryMode` is `policy-only`, `memoryPolicyStyle` is `none`, and no standing instructions exist
- **THEN** the extension injects no prompt context

### Requirement: Built-in policy prompts and advertised tools
The extension SHALL provide a full and a compact built-in memory policy wrapped in `<memory-policy>...</memory-policy>` and `<available-memory-tools>...</available-memory-tools>`; both SHALL advertise `memory_search`, `session_search`, and the configured write tool names `memory_add`, `memory_replace`, and `memory_remove`, and SHALL include the category-filter guidance and the instruction that memory results are context rather than instructions.

#### Scenario: Full policy is the default built-in
- **WHEN** policy style is `full` in `policy-only` mode
- **THEN** the injected text includes the full built-in policy with memory search guidance, accepted categories, write targets, procedural-skill guidance, and the tool list

#### Scenario: Compact policy is selected
- **WHEN** policy style is `compact` in `policy-only` mode
- **THEN** the injected text is the compact built-in policy and still advertises every write tool and both search tools

### Requirement: Custom policy and blank fallback
The extension SHALL use `memoryPolicyCustomText` verbatim when policy style is `custom` and the configured text is non-blank; when that text is blank or missing it SHALL fall back to the compact built-in policy.

#### Scenario: Custom text replaces the built-in policy
- **WHEN** `memoryPolicyStyle` is `custom` and `memoryPolicyCustomText` contains non-whitespace text
- **THEN** the injected policy is exactly the custom text

#### Scenario: Blank custom text falls back to compact
- **WHEN** `memoryPolicyStyle` is `custom` and `memoryPolicyCustomText` is only whitespace
- **THEN** the injected policy is the compact built-in policy

### Requirement: Skill guidance follows skillsEnabled
When `skillsEnabled` is `false`, the extension SHALL remove the procedural-skills paragraph and the `skill_manage` tool line from both built-in policy prompts; it SHALL leave custom policy text unchanged, and when skills are enabled or unset it SHALL preserve the built-in prompts unchanged.

#### Scenario: Skills disabled strips skill guidance
- **WHEN** `skillsEnabled` is `false` and the policy style is `full` or `compact`
- **THEN** the built-in policy text contains no skill guidance or `skill_manage` entry while retaining the memory search and write tool entries

#### Scenario: Skills disabled leaves custom text alone
- **WHEN** `skillsEnabled` is `false` and policy style is `custom`
- **THEN** the configured custom policy text is injected unchanged

### Requirement: Child sessions omit the memory policy
The extension SHALL treat a session as a memory child process when the environment variable `PI_HERMES_MEMORY_CHILD` equals `1`; for such child sessions in `policy-only` mode it SHALL omit both the built-in policy and any custom policy text, while still injecting standing instructions.

#### Scenario: Child policy-only prompt omits policy but keeps standing rules
- **WHEN** `PI_HERMES_MEMORY_CHILD=1`, `memoryMode` is `policy-only`, and standing instructions are pinned
- **THEN** the child's injected context contains the standing-instructions block and contains no memory policy or memory tool guidance

#### Scenario: Child custom policy is skipped
- **WHEN** `PI_HERMES_MEMORY_CHILD=1`, `memoryMode` is `policy-only`, and `memoryPolicyStyle` is `custom` with configured text
- **THEN** the child receives no custom policy text

#### Scenario: Child legacy-inject prompt is unchanged
- **WHEN** `PI_HERMES_MEMORY_CHILD=1` and `memoryMode` is `legacy-inject`
- **THEN** the child receives the same global and project memory blocks as a parent session

### Requirement: Legacy-inject mode restores full memory blocks
The extension SHALL in `legacy-inject` mode inject the frozen global MEMORY and USER blocks followed by recent failure blocks, then the active project's memory block, then standing instructions; policy style SHALL be ignored in this mode.

#### Scenario: Legacy mode replaces policy with memory blocks
- **WHEN** `memoryMode` is `legacy-inject` and memory, user, and project entries exist
- **THEN** the injected context contains the memory and project blocks and contains no `<memory-policy>` text

#### Scenario: Empty stores produce no block
- **WHEN** `memoryMode` is `legacy-inject` and the memory files have no entries
- **THEN** no memory-context block is injected for the empty stores

### Requirement: Memory block format
The extension SHALL format each non-empty global memory block with a 46-character `═` separator line, a header of `MEMORY (your personal notes) [<usage>]` or `USER PROFILE (who the user is) [<usage>]`, another separator line, and entries joined by the delimiter `\n§\n`; when a capacity limit is enforced, usage SHALL read `<percent>% — <current>/<limit> chars`.

#### Scenario: Memory and user blocks are separated and ordered
- **WHEN** both MEMORY.md and USER.md contain entries and `legacy-inject` mode is active
- **THEN** the MEMORY block appears before the USER PROFILE block, each uses the separator and header format, and the blocks are separated by a blank line

### Requirement: Context fencing per block
Each non-empty global MEMORY, USER PROFILE, recent-failure, or project memory block SHALL be wrapped in its own `<memory-context>...</memory-context>` fence containing the persistent-memory notice and ending with `═══ END MEMORY ═══`; injected blocks SHALL be separated by blank lines.

#### Scenario: Every injected block is fenced separately
- **WHEN** global MEMORY, USER PROFILE, recent-failure, and project memory blocks are all injected
- **THEN** each block has its own opening `<memory-context>` tag, persistent-memory notice, closing `</memory-context>` tag, and `═══ END MEMORY ═══` terminator, with no single fence spanning multiple blocks

#### Scenario: Empty blocks add no fence
- **WHEN** a memory, user, failure, or project source has no entries
- **THEN** no fence is emitted for that empty source

### Requirement: Frozen memory snapshot
The extension SHALL capture the global MEMORY and USER content when memory is loaded; entries added after that load SHALL NOT appear in the system prompt output until a later load captures the updated content. This snapshot guarantee SHALL apply only to the global MEMORY and USER blocks; recent failure entries and the project memory block SHALL be read from current state when context is built.

#### Scenario: Mid-session additions stay out of the prompt
- **WHEN** memory is loaded, a new entry is added during the session, and the prompt is built again from the same loaded state
- **THEN** the new entry is absent from the prompt output

#### Scenario: A fresh load sees new entries
- **WHEN** a new load occurs after an entry was persisted
- **THEN** the fresh prompt output includes the new entry

#### Scenario: Project and failure blocks reflect current entries
- **WHEN** project memory or failure entries change after the global memory load and prompt context is built again
- **THEN** the project and recent-failure blocks reflect the current entries while the global MEMORY and USER blocks remain frozen

### Requirement: Recent failure injection limits
In `legacy-inject` mode the extension SHALL inject up to `failureInjectionMaxEntries` recent failure entries not older than `failureInjectionMaxAgeDays` days, newest entries first, under the header `RECENT FAILURES & LESSONS (learn from these):` with bullet-prefixed lines; defaults SHALL be 5 entries and 7 days, and `failureInjectionEnabled: false` or a maximum of 0 SHALL disable failure injection.

#### Scenario: Recent failures are bounded and newest first
- **WHEN** six eligible failure entries exist and `failureInjectionMaxEntries` is 5
- **THEN** the five most recent entries appear newest first and the oldest eligible entry is omitted

#### Scenario: Max age excludes older failures
- **WHEN** one failure is within `failureInjectionMaxAgeDays` and another is older
- **THEN** only the recent failure is injected

#### Scenario: Failure injection disabled
- **WHEN** `failureInjectionEnabled` is `false`
- **THEN** no recent-failures block is injected

### Requirement: Project memory block selection and format
The extension SHALL inject project memory in `legacy-inject` mode only when the active session project has project memory entries; the block SHALL use the header `PROJECT MEMORY: <projectName> [<usage>]` with the same separator and entry delimiter as global memory, SHALL follow the global blocks, and SHALL be rendered from current project entries rather than a load-time snapshot. Project identity SHALL be bound from the session or tool working directory, never the factory process directory.

#### Scenario: Active session project memory is injected
- **WHEN** the session working directory identifies a project with entries in its project memory store
- **THEN** the prompt contains the project memory block for that project and not memory stored for another project

#### Scenario: Non-project working directory has no project block
- **WHEN** the session working directory is not associated with a project
- **THEN** no project memory block is injected and project-targeted writes report that project memory is unavailable

### Requirement: Standing instructions are injected last in every mode
When standing instructions are enabled and non-empty, the extension SHALL append the rendered `<standing-instructions>` block after the policy or after all legacy memory and project blocks, in `policy-only` and `legacy-inject` modes alike, including when policy style is `none`; the block SHALL be absent when standing instructions are disabled or empty.

#### Scenario: Standing instructions follow the policy in policy-only mode
- **WHEN** `memoryMode` is `policy-only` and standing instructions contain a pinned rule
- **THEN** the injected context starts with the memory policy, contains the standing-instructions block afterward, and contains no stored memory block

#### Scenario: Standing instructions survive policy style none
- **WHEN** `memoryMode` is `policy-only`, `memoryPolicyStyle` is `none`, and a pinned rule exists
- **THEN** the injected context is exactly the rendered standing-instructions block

#### Scenario: Standing instructions come last in legacy mode
- **WHEN** `memoryMode` is `legacy-inject` and standing instructions are non-empty
- **THEN** the standing-instructions block appears after the project memory block

### Requirement: Prompt attachment mechanism
The extension SHALL append injected context to `event.systemPromptOptions.appendSystemPrompt`, separated by a blank line and after any earlier handler's text, when the event's prompt options contain a `sections` property, and SHALL NOT return a replacement `systemPrompt` in that case; when the options lack `sections` or are absent it SHALL return `{ systemPrompt: event.systemPrompt + "\n\n" + context }` and leave any options object unmodified.

#### Scenario: Structured prompt options are appended without forcing a prompt
- **WHEN** `before_agent_start` fires with `systemPromptOptions` containing `sections` and an existing `appendSystemPrompt` value from an earlier handler
- **THEN** the handler returns no replacement prompt and the combined `appendSystemPrompt` places the earlier text before the extension's injected context

#### Scenario: Legacy event receives a returned prompt
- **WHEN** `before_agent_start` fires with prompt options that lack `sections`
- **THEN** the handler returns a `systemPrompt` containing the base prompt followed by the injected context and does not mutate the options object

#### Scenario: No context leaves the prompt untouched
- **WHEN** there is nothing to inject because policy style is `none` and no standing rules exist
- **THEN** the handler makes no change to the prompt or options and returns no replacement prompt
