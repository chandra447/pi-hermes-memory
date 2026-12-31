## ADDED Requirements

### Requirement: Correction conversation excludes tool output
The recent conversation in a correction prompt SHALL leave out tool-result messages, and they SHALL NOT take slots in the 6-message window.

#### Scenario: Tool output is printed during the session
- **WHEN** the session branch contains user, assistant and tool-result messages and a correction save runs
- **THEN** the prompt contains the user and assistant text and none of the tool output
- **AND** a full window of user and assistant messages is still included when tool results are more recent
