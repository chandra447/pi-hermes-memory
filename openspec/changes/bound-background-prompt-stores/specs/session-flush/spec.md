## ADDED Requirements

### Requirement: Flush prompts bound embedded store excerpts
The direct session flush prompt SHALL cap each of the current memory, current user profile, and current project memory sections at 5,000 characters. A store that fits SHALL be included unchanged. A larger store SHALL contribute the whole entries nearest its end that fit, in store order and never truncated, and the section SHALL state how many entries were omitted.

#### Scenario: Oversized stores keep the last whole entries
- **WHEN** the memory, user, or project store exceeds 5,000 characters
- **THEN** the direct flush prompt limits each section to at most 5,000 characters, keeps the entries nearest the end of the store that fit whole in their stored order, and states the number of omitted entries

#### Scenario: Store with only oversized entries is not shown as empty
- **WHEN** every entry in a store is larger than 5,000 characters
- **THEN** the section states the number of omitted entries and is not presented as empty
