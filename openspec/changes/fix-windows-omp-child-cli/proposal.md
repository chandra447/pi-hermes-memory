## Why

Automatic over-capacity consolidation fails on Windows under standalone OMP hosts with `Unable to resolve a directly executable Pi CLI on Windows`, because the Windows child resolver only looks for Pi's `cli.js`, `pi.exe`/`pi.com`, or `pi.cmd`/`pi.bat` shims and never falls back to `omp.exe`.

Tier: mini. Capabilities: `background-review`. Not breaking.

## What Changes

- Add a Windows fallback after Pi CLI/executable/shim lookup that resolves a standalone `omp.exe` or `omp.com` host from the current executable path, `PATH`, or `%LOCALAPPDATA%\omp`.
- Preserve existing non-Windows `pi` launches and Windows Pi resolution precedence so Pi always wins when both Pi and OMP are installed.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `background-review`: add standalone Windows OMP fallback requirement alongside existing cross-platform child launch resolution.

## Impact

- **Code**: `src/handlers/pi-child-process.ts`.
- **Tests**: `tests/handlers/pi-child-process.test.ts` adds Windows standalone OMP fallback and precedence tests.

## Out of scope

- Switching automatic over-capacity consolidation to the in-process direct transport.
- Changing non-Windows child invocation behavior or Pi CLI/shim resolution precedence on Windows.
- Changing child prompt arguments, tool allowlists, extension isolation, or watchdog behavior.
