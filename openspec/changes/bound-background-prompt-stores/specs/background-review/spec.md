## ADDED Requirements

### Requirement: Review prompts bound embedded store excerpts
Both background review transports SHALL cap each of the current memory, current user profile, and current project memory sections at 5,000 characters. A store that fits SHALL be included unchanged. A larger store SHALL contribute the whole entries nearest its end that fit, in store order and never truncated, and the section SHALL state how many entries were omitted.

#### Scenario: Oversized stores keep the last whole entries
- **WHEN** the memory, user, or project store exceeds 5,000 characters
- **THEN** both direct and subprocess review prompts limit each section to at most 5,000 characters, keep the entries nearest the end of the store that fit whole in their stored order, and state the number of omitted entries

#### Scenario: Store with only oversized entries is not shown as empty
- **WHEN** every entry in a store is larger than 5,000 characters
- **THEN** the section states the number of omitted entries and is not presented as empty
