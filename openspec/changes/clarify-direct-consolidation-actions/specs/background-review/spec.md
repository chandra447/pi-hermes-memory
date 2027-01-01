## ADDED Requirements

### Requirement: Consolidation takes precedence over review failure attribution
For a direct failure consolidation, the scope of the matched sources SHALL take precedence over the current-project attribution in the Failure target scenario. The active project and model-supplied text MUST NOT override that scope. Ordinary review additions SHALL still use the current project.

#### Scenario: Shortening a global lesson while working in a project
- **WHEN** a global lesson is removed and a condensed lesson is added with A active
- **THEN** the saved lesson remains global in Markdown and search after reload

#### Scenario: Shortening a lesson for another project
- **WHEN** A is active and a direct pass for B shortens a lesson from B
- **THEN** the result belongs to B alone, even if the response suggests a different project

#### Scenario: A new review lesson uses the active project
- **WHEN** an ordinary review adds a new failure with A active
- **THEN** the lesson is attributed to A, not to the scope of any preceding consolidation
