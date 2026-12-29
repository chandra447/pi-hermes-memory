## ADDED Requirements

### Requirement: Factory options for embedding hosts
The default export SHALL accept an optional second argument with optional `config` and `model` fields, and SHALL read it once when the factory runs. Later changes to the passed object SHALL have no effect on the running extension. A call with only the Pi API, or with an options object that has neither field, SHALL behave exactly as before this argument existed.

#### Scenario: Plain Pi install
- **WHEN** Pi calls the factory with the Pi API only and the config file has no `subprocessFallback` key
- **THEN** configuration, model choice, transports, time budgets, and messages are the same as without factory options

#### Scenario: Empty options object
- **WHEN** a host calls the factory with `{}` as the second argument
- **THEN** the extension behaves as if it had been called with the Pi API only

#### Scenario: Options are read once
- **WHEN** the host changes a key of the `config` object it passed after the factory has returned
- **THEN** the running extension keeps the value it read when the factory ran
