## Why

The extension's reliability bugs cluster in hand-rolled orchestration: timers that overflow Node's limit (#320), shared deadlines and minimum-time checks in consolidation (#332), retries across fallback models (#242), unbounded retry loops (#330), database handles closed while queued work still runs (#313), and lock connections that are never closed on shutdown or reload (#335). Each fix re-implements timeouts, retries, cancellation or cleanup by hand, and each review has to re-derive the same invariants. Effect v4 provides these as tested primitives (`Effect.timeout`, `Schedule`, interruption, `Scope`), plus typed errors that make failure paths visible in signatures, which also makes the codebase easier for contributors and coding agents to extend safely.

## What Changes

- Add `effect` (4.2.1, zero dependencies) as a runtime dependency.
- Re-implement every side-effecting module (file and SQLite I/O, locks, child processes, model calls, timers, retries, consolidation, background review, session flush, session indexing, skills storage, configuration loading, tools and commands) as Effect programs with typed errors and scoped resources.
- Keep pure modules (content scanner, session parser, FTS query builder, prompt text builders) as plain TypeScript.
- Keep the Pi boundary Promise-based: event handlers, tool `execute`, and command handlers convert with `Effect.runPromise` at the edge. Exported functions keep their current signatures, result shapes and error messages.
- Enforce subpath imports (`effect/Effect`, never `effect`) in `npm run check` to keep startup cost low.
- No user-visible behavior changes. No config keys, tool names, tool parameters, commands, file formats or storage paths change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. This is a behavior-preserving refactor (`skip_specs: true`): the baseline specs under `openspec/specs/` are the contract it must keep.

## Impact

- **Code**: `src/store/*` (except pure helpers), `src/handlers/*`, `src/tools/*`, `src/config.ts`, `src/project.ts`, `src/paths.ts`, the migration modules, `src/memory-initialization.ts`, `src/lifecycle-timing.ts`, `src/index.ts`.
- **Dependencies**: `effect` becomes the second runtime dependency after `strip-ansi`.
- **Startup**: extension import time under tsx/jiti may grow by at most 60 ms over the current baseline (~483 ms on an M-series Mac, `scripts/benchmark-memory-startup.mjs`).
- **Contributors**: new code follows the Effect conventions in `AGENTS.md`.
- **Open PRs**: most open PRs touch migrated modules and will need a rebase; maintainers help with it.
