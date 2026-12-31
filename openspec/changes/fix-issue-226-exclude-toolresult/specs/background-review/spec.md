## MODIFIED Requirements

### Requirement: Conversation snapshot for review
The extension SHALL build the review conversation from session branch entries using `[USER]: ` for user-role messages and `[ASSISTANT]: ` for every other non-`toolResult` message with text, excluding `toolResult` messages, joining parts with a blank line, and SHALL normally include every message part but limit the prompt to the most recent `reviewRecentMessages` parts when that value is a positive finite number.

#### Scenario: Full conversation by default
- **WHEN** `reviewRecentMessages` is 0 or unset and the session branch has 10 messages
- **THEN** the review prompt contains the oldest and newest messages

#### Scenario: Recent-message window
- **WHEN** `reviewRecentMessages` is 3
- **THEN** only the 3 most recent message parts appear in the review prompt

#### Scenario: Flush limit does not affect review
- **WHEN** `flushRecentMessages` is set to 2 while `reviewRecentMessages` is 0
- **THEN** the review prompt still includes the oldest messages

#### Scenario: Short conversation guard uses full history
- **WHEN** the full branch has fewer than 4 message parts
- **THEN** no review request is made even if the thresholds were met
- **AND** the guard is evaluated before the recent-message window is applied

#### Scenario: Branch read failure is tolerated
- **WHEN** reading the session branch throws
- **THEN** the review attempt is skipped without surfacing an error or crashing the agent

#### Scenario: Message text extraction and truncation
- **WHEN** a message carries string content, multiple text blocks, or non-text blocks such as tool calls
- **THEN** text blocks are joined with newlines, non-text blocks contribute no prompt text, and each message contributes at most 500 characters
- **AND** entries with no extractable text are skipped

#### Scenario: Non-user message prefixes
- **WHEN** the branch contains assistant or other non-user, non-`toolResult` messages with text content
- **THEN** each is rendered with the `[ASSISTANT]: ` prefix

#### Scenario: Tool-result messages are excluded
- **WHEN** the branch contains `toolResult` messages with text content
- **THEN** those messages are omitted from the review conversation snapshot and do not count toward the 4-part short-conversation guard or consume recent-message window slots

#### Scenario: Memory readiness before review
- **WHEN** a memory-ready hook is supplied and a review triggers
- **THEN** the hook is awaited before memory stores are read for the prompt
- **AND** if the session is cancelled while waiting, no completion or child process starts
