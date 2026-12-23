## ADDED Requirements

### Requirement: Replacement refusal echoes the original entry
When whole-entry replacement validation refuses content, the failure message SHALL include the metadata-stripped original entry verbatim after the missing-units list, and SHALL suggest `memory_remove` plus `memory_add` for lossy rewrites.

#### Scenario: Multi-line refusal echoes the original lines
- **WHEN** a multi-line entry is replaced with a fragment missing sibling lines
- **THEN** the failure includes the original entry verbatim and the remove-plus-add guidance

#### Scenario: Single-line refusal echoes the original sentences
- **WHEN** a one-line multi-sentence entry is replaced while omitting a sentence
- **THEN** the failure includes the full original entry verbatim

### Requirement: Replace tool description states the whole-entry rule
The `memory_replace` tool description, its `content` parameter description, and the shared memory tool description SHALL state that `content` must include the entire existing entry verbatim, including for single-line multi-sentence entries.

#### Scenario: Registered tool description documents the rule
- **WHEN** memory tools are registered
- **THEN** the `memory_replace` description and `content` schema mention that the entire existing entry must be included verbatim
