## ADDED Requirements

### Requirement: Automatic consolidation accepts condensed whole-entry rewrites
Automatic policy-only overflow consolidation SHALL accept a net-shrinking batch that replaces exact presented whole entries with shorter rewrites even when the replacement contains no verbatim sibling sentence or line; the whole-entry loss guard SHALL remain enforced for manual replace and atomic plans.

#### Scenario: Multi-unit shortening replacement commits
- **WHEN** an over-goal sweep replaces a multi-sentence or multi-line presented entry with a shorter rewrite sharing no verbatim sentences or lines and the batch shrinks encoded usage
- **THEN** the batch commits, the Markdown store shrinks, and the episode completes without an invalid-proposal warning

### Requirement: Sweep notes include commit rejection details
Automatic policy-only overflow consolidation SHALL record a commit rejection's underlying message in a sweep note while keeping the sanitized warning text for invalid proposals.

#### Scenario: Unsafe commit rejection is diagnosed
- **WHEN** a parsed proposal is rejected during commit as unsafe or invalid
- **THEN** the sweep warning remains the sanitized invalid-proposal warning
- **AND** the sweep note includes the commit reason and message collapsed to one bounded line
