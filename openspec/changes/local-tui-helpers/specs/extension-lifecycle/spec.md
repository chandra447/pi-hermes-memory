## ADDED Requirements

### Requirement: Hosts without a separate terminal UI package
The extension SHALL load and register its tools, commands, and events on hosts that provide only the extension API and no separate terminal UI package, and its package metadata SHALL declare no runtime or peer dependency on one. Tool result views SHALL render as plain text rows for any viewport width.

#### Scenario: Extension package has no runtime terminal UI dependency
- **WHEN** the package manifest is inspected
- **THEN** it declares no runtime or peer dependency on a separate terminal UI package

#### Scenario: Expanded results render as padded rows
- **WHEN** an expanded tool result contains wide characters and ANSI styling at a narrow width
- **THEN** every rendered row is padded to the viewport width and wide characters are never split

#### Scenario: Expanded styling keeps the card background
- **WHEN** an expanded tool result resets ANSI styling between lines
- **THEN** the tool-card background stays active across every rendered row
