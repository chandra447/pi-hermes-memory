## ADDED Requirements

### Requirement: Correction save without subprocess fallback
When `subprocessFallback` is `false` and the transport is `direct`, a correction save whose direct completion returns `ok: false` or throws SHALL start no child and SHALL log one warning naming the direct failure reason and `subprocessFallback`. An aborted completion SHALL stay silent. The correction failure memory SHALL still be recorded. This takes precedence over the correction save transport requirement.

#### Scenario: Failed correction save is not retried in a child
- **WHEN** `subprocessFallback` is `false` and the direct correction save returns `ok: false` with `fallbackReason: "no_model"`
- **THEN** no child runs and one warning names the failure reason and `subprocessFallback`

#### Scenario: Aborted correction save stays silent
- **WHEN** `subprocessFallback` is `false` and the direct correction save returns `fallbackReason: "aborted"`
- **THEN** no child runs and no warning is logged

#### Scenario: Failure memory is still recorded
- **WHEN** `subprocessFallback` is `false` and the direct correction save fails
- **THEN** the correction is still recorded as a failure memory

#### Scenario: Forced subprocess transport is unaffected
- **WHEN** `subprocessFallback` is `false` and `reviewTransport` is `subprocess`
- **THEN** the correction runs as a child subprocess as before
