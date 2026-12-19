## Why

The extension's reliability bugs cluster in hand-written async orchestration: timers that overflow Node's limit (#320), a shared consolidation deadline whose minimum-time check fails for short budgets (#332), retries across fallback models (#242), unbounded retry loops (#330), database handles closed while queued work still runs (#313), and lock connections never closed on shutdown or reload (#335). Each fix re-implements timeouts, retries, cancellation or cleanup by hand, and each review re-derives the same invariants. Effect v4 provides these as tested building blocks (`Effect.timeout`, `Schedule`, interruption, `Scope`) and puts failures in type signatures.

## What Changes

- Add `effect` 4.2.1 (no dependencies of its own) as a runtime dependency, pinned exactly.
- Rewrite the async orchestration modules on Effect: the markdown mutation lock wait, child-process prompts and the model fallback chain, background review, correction detection, session flush, consolidation, background session indexing, memory initialization, and extension startup/shutdown.
- Keep synchronous code (SQLite access, config, paths, project detection, prompt building, scanner, parsers) as plain TypeScript.
- Add `src/effect/` with the only Promise boundary (`runAbortable`), a `Clock` built from injectable time functions, and the per-instance runtime.
- Enforce the conventions in `npm run check` (`scripts/check-effect-conventions.mjs`).
- Close the lock-database connections an extension instance opened when it shuts down or reloads (#335).
- Interrupt background overflow sweeps at shutdown instead of letting them outlive the session.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. Behavior is preserved (`skip_specs: true`); the baseline specs under `openspec/specs/` are the contract. The two lifecycle changes above (closing lock connections, interrupting sweeps at shutdown) are resource cleanup that no spec or test asserts the opposite of.

## Impact

- **Code**: `src/effect/*` (new), `src/store/markdown-mutation-lock.ts`, `src/handlers/{pi-child-process,review-memory-ops,background-review,correction-detector,session-flush,auto-consolidate,session-backfill,session-live-index}.ts`, `src/memory-initialization.ts`, `src/index.ts`.
- **Tests**: no existing test changes. New tests cover the boundary, the clock and each shutdown path.
- **Dependencies**: `effect` becomes the second runtime dependency after `strip-ansi` (~16 MB installed).
- **Startup**: at most +15% extension import time under Pi's jiti loader.
- **Contributors**: Effect conventions in `AGENTS.md`; orchestration code is where Effect appears.
- **Open PRs**: PRs touching the listed modules need a rebase; maintainers help.
