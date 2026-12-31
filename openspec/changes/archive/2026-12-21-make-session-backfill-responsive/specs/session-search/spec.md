## ADDED Requirements

### Requirement: Partial history coverage
Legacy session_search SHALL expose incomplete coverage alongside its normal result while discovery or indexing is pending, paused or incomplete due to errors. It SHALL preserve existing validation messages and remove the notice after a successful drain.

#### Scenario: Empty index under construction
- **WHEN** no messages are indexed yet during discovery
- **THEN** the empty-index error also carries an incomplete coverage indicator

#### Scenario: Search during and after import
- **WHEN** a match exists before the last eligible file commits
- **THEN** the early result indicates partial coverage and a repeat after completion does not
