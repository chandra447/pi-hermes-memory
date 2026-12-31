## ADDED Requirements

### Requirement: Skills manager keyboard and input handling
The `/memory-skills` manager SHALL accept legacy and Kitty CSI-u key encodings for every key it handles, call host render requests and terminal size queries only when available, and edit search text by grapheme cluster so cursor movement and deletion never split Unicode characters.

#### Scenario: Kitty CSI-u keys drive the manager
- **WHEN** the manager receives Kitty CSI-u encodings for space, g, slash, Enter, or Escape
- **THEN** they perform the same selection, move, search, filter apply, and close actions as their legacy key equivalents

#### Scenario: Search backspace keeps Unicode text well-formed
- **WHEN** the search field contains `a😀` and backspace is pressed
- **THEN** the emoji is removed as one grapheme, the value is `a`, and the rendered output has no unpaired surrogate

#### Scenario: Host UI capabilities are optional
- **WHEN** the host UI object provides only a terminal size or omits render requests
- **THEN** the manager renders and handles input without throwing and uses the available size when present
