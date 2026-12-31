## Why

A full memory store on standalone OMP cannot consolidate automatically, so the write is refused with `Unable to resolve a directly executable Pi CLI on Windows` (#211). Consolidation starts a watchdog script with the running program, and a compiled host such as `omp.exe` cannot run a script. OMP also rejects the `--exclude-tools` argument that memory children need, so locating `omp.exe` does not help.

Tier: mini. Capabilities: `consolidation`. Not breaking.

## What Changes

- On hosts that cannot start a memory child process, automatic and manual consolidation run in-process with the session's model.
- That completion holds the consolidation lock, so parallel overflowing writes do not each request a consolidation.
- Failures report why no space was freed, without attempting a child process.
- Hosts that can start a child process behave as before.

The existing requirement said automatic consolidation never uses direct transport, so the delta modifies it. The maintainer chose the in-process direction on #211 and approved the delta on 2026-12-28.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `consolidation`: add behavior for hosts without child-process support and limit the direct-transport requirement to hosts that have it.

## Impact

- **Code**: `src/handlers/auto-consolidate.ts`, `src/handlers/pi-child-process.ts`, `src/index.ts`.
- **Tests**: `tests/handlers/auto-consolidate.test.ts`, `tests/handlers/pi-child-process.test.ts`, `tests/consolidation-without-child.test.ts`.

## Out of scope

- Subprocess fallback for background review, session flush, and correction capture on these hosts. Their default in-process transport already works there.
- Policy-only overflow sweeps, which already prefer an in-process completion.
- Launching OMP as a memory child process.
