## ADDED Requirements

### Requirement: Synced mutations stay in their project scope
SQLite mirror replacement, substring removal, and exact removal triggered by a Markdown edit SHALL affect only rows in the requested target and project scope, where a null project means global; rows in other project scopes SHALL remain untouched.

#### Scenario: Global and project-scoped edits do not cross scopes
- **WHEN** global and project-scoped memory rows share matching text and a global replace, exact removal, or substring removal runs, or a project-scoped replace or removal runs
- **THEN** only rows in the requested target and project scope change or are deleted, and rows in other scopes remain unchanged
