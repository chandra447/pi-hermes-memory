## ADDED Requirements

### Requirement: Windows standalone OMP child fallback
On `win32`, when no Pi CLI JavaScript file, `pi.exe`/`pi.com`, or `pi.cmd`/`pi.bat` shim with an adjacent Pi `cli.js` can be resolved, the extension SHALL fall back to an existing standalone `omp.exe` or `omp.com` executable from the current executable path, then `PATH`, then `%LOCALAPPDATA%\omp`, and SHALL still error when none exists.

#### Scenario: Standalone OMP resolved from current executable path
- **WHEN** the platform is `win32`, no Pi CLI or Pi executable is available, and the current executable path is an existing `omp.exe`
- **THEN** the child invocation uses that `omp.exe` path with the prompt arguments

#### Scenario: Standalone OMP resolved from PATH
- **WHEN** the platform is `win32`, no Pi CLI or Pi executable is available, and `omp.exe` exists on `PATH`
- **THEN** the child invocation uses the `omp.exe` path from `PATH` with the prompt arguments

#### Scenario: Standalone OMP resolved from LOCALAPPDATA
- **WHEN** the platform is `win32`, no Pi CLI or Pi executable is available, `PATH` has no `omp.exe`, and `%LOCALAPPDATA%\omp\omp.exe` exists
- **THEN** the child invocation uses `%LOCALAPPDATA%\omp\omp.exe` with the prompt arguments

#### Scenario: Pi takes precedence over standalone OMP
- **WHEN** the platform is `win32` and both an earlier `omp.exe` on `PATH` and a later `pi.exe` on `PATH` exist
- **THEN** the child invocation uses `pi.exe`

#### Scenario: Neither Pi nor OMP resolvable on Windows
- **WHEN** the platform is `win32` and neither a Pi CLI/executable/shim nor a standalone OMP executable exists
- **THEN** child invocation resolution throws `Unable to resolve a directly executable Pi CLI on Windows`
