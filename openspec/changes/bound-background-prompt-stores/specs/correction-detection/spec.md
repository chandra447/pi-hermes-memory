## ADDED Requirements

### Requirement: Correction prompts bound embedded store excerpts
Correction save prompts SHALL cap each of the current memory, current user profile, and current project memory sections at 5,000 characters. When a store fits within 5,000 characters it SHALL be included unchanged; when it exceeds that budget, whole entries SHALL be selected newest-first and any entry that would exceed the remaining budget SHALL be omitted without truncation.

#### Scenario: Oversized stores keep the newest whole entries
- **WHEN** the memory, user, or project store exceeds 5,000 characters or contains an entry larger than 5,000 characters
- **THEN** correction save prompts limit each section to at most 5,000 characters, keep the newest entries that fit whole, and omit older and oversized entries
