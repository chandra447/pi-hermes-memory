## ADDED Requirements

### Requirement: Partial Markdown sync failure notification
When Markdown synchronization completes with one or more failure entries, `/memory-sync-markdown` SHALL notify with error severity prefixed `❌ Markdown sync failed:`, report the failed scope count and first failure, and state that re-running retries failed scopes; scopes that succeeded SHALL remain and complete-sync success SHALL NOT be reported.

#### Scenario: Command reports partial sync failure without rolling back successful scopes
- **WHEN** `/memory-sync-markdown` runs with one scope failing and another importing entries
- **THEN** it notifies with `❌ Markdown sync failed:`, the failed scope count, the first failure, and retry guidance; the successful scope's SQLite rows remain and no completion-success text is shown
