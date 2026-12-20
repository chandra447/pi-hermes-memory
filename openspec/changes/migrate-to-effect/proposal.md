## Why

Several handlers implement their own deadlines and cancellation. A timer firing after shutdown previously triggered closed-database warnings (#313). SDK hosts also retain lock connections after session disposal (#335). Use Effect to give asynchronous work explicit ownership and preserve the synchronous storage APIs.

## What Changes

- Add `effect` 4.2.1 (no dependencies of its own) as a runtime dependency, pinned exactly.
- Use `.ts` paths for relative source imports to avoid repeated jiti probes for missing `.js` files.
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

- `extension-lifecycle` adds session cleanup for lock handles and overflow sweeps.

## Impact

- **Code**: `src/effect/*` (new), `src/store/markdown-mutation-lock.ts`, `src/handlers/{pi-child-process,review-memory-ops,background-review,correction-detector,session-flush,auto-consolidate,session-backfill,session-live-index}.ts`, `src/memory-initialization.ts`, `src/index.ts`.
- **Tests**: no existing test changes. New tests cover the boundary, the clock and each shutdown path.
- **Dependencies**: `effect` becomes the second runtime dependency after `strip-ansi` (~16 MB installed).
- **Startup**: at most +15% extension import time under Pi's jiti loader.
- **Contributors**: Effect conventions in `AGENTS.md`; orchestration code is where Effect appears.
- **Open PRs**: PRs touching the listed modules need a rebase; maintainers help.
