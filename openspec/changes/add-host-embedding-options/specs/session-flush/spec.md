## ADDED Requirements

### Requirement: Flush without subprocess fallback
When `subprocessFallback` is `false` and the transport is `direct`, a direct flush that returns `ok: false` or throws SHALL start no child. A compact flush SHALL show one compact failure warning that names the direct failure and `subprocessFallback`. A shutdown flush or a cancelled compact flush SHALL stay silent. This takes precedence over the direct-first fallback requirement.

#### Scenario: Compact flush miss is reported
- **WHEN** `subprocessFallback` is `false` and the direct compact flush returns `ok: false` with budget remaining
- **THEN** no child runs and one warning says the flush did not save and names `subprocessFallback`

#### Scenario: Shutdown flush miss stays silent
- **WHEN** `subprocessFallback` is `false` and the direct shutdown flush throws
- **THEN** no child runs and no notification is shown

#### Scenario: Forced subprocess transport is unaffected
- **WHEN** `subprocessFallback` is `false` and `reviewTransport` is `subprocess`
- **THEN** one child runs with the full flush budget as before
