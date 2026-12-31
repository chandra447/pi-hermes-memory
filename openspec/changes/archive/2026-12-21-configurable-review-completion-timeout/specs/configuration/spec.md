## ADDED Requirements

### Requirement: Review completion timeout validation
The extension SHALL default `reviewCompletionTimeoutMs` to 120000 and accept only integer values from 1000 to 600000. Integers below 1000 or above 600000 SHALL clamp to the nearest bound with one startup warning; non-integer, non-finite, or non-numeric values SHALL fall back to 120000 with one startup warning.

#### Scenario: Default review completion timeout
- **WHEN** `reviewCompletionTimeoutMs` is omitted from the config file
- **THEN** the effective value is 120000 and no warning is emitted

#### Scenario: Valid review completion timeout values
- **WHEN** `reviewCompletionTimeoutMs` is an integer from 1000 to 600000 such as 1000, 300000, or 600000
- **THEN** that exact value is used and no warning is emitted

#### Scenario: Out-of-range review completion timeout clamps
- **WHEN** `reviewCompletionTimeoutMs` is 900000 or 500
- **THEN** the effective value is clamped to 600000 or 1000 respectively and exactly one warning names the configured value and the bound

#### Scenario: Invalid review completion timeout falls back
- **WHEN** `reviewCompletionTimeoutMs` is a non-integer such as 1500.5, non-finite such as 1e999, or a non-number such as `"300000"`
- **THEN** the effective value is 120000 and exactly one warning names the invalid value and the default
