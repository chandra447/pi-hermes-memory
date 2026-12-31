## MODIFIED Requirements

### Requirement: Whole-entry replacement validation
Manual replace and atomic mutation plans SHALL refuse content that omits any sibling fact: for multi-line entries each non-empty line is a unit, and for single-line entries each sentence split after `.`/`!`/`?`/`;` plus whitespace or CJK `。`/`！`/`？`/`；` is a unit; omitted units SHALL fail with `Refusing replace`. Automatic overflow consolidation replacing exact presented whole entries under a net shrink is exempt.
#### Scenario: Multi-line fragment replacement is refused
- **WHEN** a multi-line entry (`Name`, `OS`, `Preference`) is replaced using only the `Name` line and its value
- **THEN** the replacement fails with `Refusing replace: the matched entry has 3 lines, but 'content' does not include 2 of them`
- **AND** the original sibling lines remain stored
#### Scenario: Single-line multi-sentence fragment is refused
- **WHEN** a one-line entry with three sentences is replaced by editing one sentence without including the sibling sentences
- **THEN** the failure reports `3 sentences` and the original entry remains unchanged
#### Scenario: Full single-line replacement is accepted
- **WHEN** a one-line multi-sentence replacement includes every original sentence while editing one
- **THEN** the replacement succeeds and the updated entry is stored
#### Scenario: CJK sentences split without spaces
- **WHEN** a one-line CJK entry with three `。`-terminated facts is partially replaced
- **THEN** it is treated as three sentences and refused
#### Scenario: Multiline full replacement is accepted
- **WHEN** a multi-line entry is replaced with content containing all original lines (with one edited)
- **THEN** the replacement succeeds and metadata is stripped from comparison
#### Scenario: Batch plan enforces the same rule
- **WHEN** a batch mutation plan replace would drop sibling facts
- **THEN** the plan fails with `Refusing replace` and file bytes remain unchanged
#### Scenario: Automatic consolidation may shorten a whole entry
- **WHEN** automatic overflow consolidation replaces an exact presented multi-sentence or multi-line entry with a net-shrinking rewrite that omits original units
- **THEN** the batch commits without a `Refusing replace` failure and the store shrinks
