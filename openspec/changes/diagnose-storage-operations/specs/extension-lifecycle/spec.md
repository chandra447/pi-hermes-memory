## ADDED Requirements

### Requirement: Private storage operation timing

When `PI_TIMING` is set to `1`, the extension SHALL report the duration of each guarded memory mutation, memory search and SQLite session search including readiness. Storage timing lines SHALL contain only the fixed prefix, an allowlisted operation, success or failure and elapsed milliseconds. Timing SHALL preserve the original result or exception.

#### Scenario: Guarded operation completes
- **WHEN** timing is enabled at invocation of `memory_add`, `memory_remove`, `memory_replace`, `memory_search` or guarded `session_search`
- **THEN** the label is `storage.<tool>.failure` for a rejection or `details.success === false`, and `storage.<tool>.success` otherwise, including any wait for initialization

#### Scenario: Logging fails
- **WHEN** the stderr logger throws
- **THEN** the original tool result or rejection reaches the caller unchanged

#### Scenario: Rejected operation with private data
- **WHEN** a guarded write rejects with a message containing memory content
- **THEN** the failure timing omits the message and arguments and the original exception reaches the caller

#### Scenario: Timing disabled
- **WHEN** an ordinary search runs with timing disabled
- **THEN** no operation timing line is emitted and the timing code reads no clock
