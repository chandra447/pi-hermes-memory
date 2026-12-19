## Context

Pi loads the extension from TypeScript source through jiti on every start (and again in every background-review or consolidation child process) and talks to it only through Promise-based callbacks: event handlers, tool `execute`, and command handlers. Reload re-evaluates the module graph; `/new`, `/resume` and `/fork` call the extension factory again in the same graph.

The reliability bugs cluster in async orchestration: timeouts and shared deadlines, retries across fallback models, cancellation of child processes, background work racing shutdown, and resources nobody closes. The synchronous core (`node:sqlite` access, config parsing, path resolution, project detection, prompt building) has not produced that class of bug.

The test suite (61 files, `node:test` under tsx) exercises exported functions directly, injects time through `now` / `setTimeoutFn` options, and pins exact error and notification strings. It is the behavior contract for this refactor, together with the baseline specs under `openspec/specs/`.

This design was reviewed by a five-model panel (architecture, execution, governance, risk, cost). Every reviewer measured or ran what it cited; the decisions below are their consensus.

## Goals / Non-Goals

**Goals:**

- Async orchestration (timeouts, deadlines, retries, cancellation, background work, resource lifetime) is written as Effect programs with typed errors.
- Every resource the extension opens for a session (lock connections, background fibers, child processes) has one owner and is released on shutdown, reload and interruption, within a bounded time.
- One convention for contributors and coding agents, enforced by `npm run check`.

**Non-Goals:**

- Wrapping synchronous code in Effect. Synchronous APIs (`DatabaseManager`, SQLite stores, session indexing and search, config, paths, project detection, prompt and text builders, the content scanner, parsers) stay plain TypeScript. `Effect.runSync` is banned: it throws at runtime as soon as anything asynchronous appears below it, and the type system does not show this.
- Changing any user-visible behavior, configuration key, tool or command, message text, file format or storage path.
- Editing existing tests. New tests may be added.
- `effect/Schema`, `effect/Config`, `effect/sql`, `@effect/vitest` or the platform `FileSystem`.

## Decisions

1. **Effect by capability, not by file.** A module moves to Effect when it needs at least one of: a timeout or deadline, a retry schedule, interruption, scoped release of a resource, or structured concurrency. The migration list is in the Migration Plan; everything else is out of scope.

2. **One Promise boundary.** Pi callbacks and exported Promise functions run Effect programs only through `src/effect/boundary.ts`: `runAbortable(effect, signal?)` for a call, and a per-instance `TaskOwner` (`fork`, `run`, `drain`, `close`) for background work. An aborted caller signal rejects with `signal.reason` (plain `Effect.runPromise` rejects with "All fibers interrupted"). Interruption by shutdown rejects with the existing closed-session error ("Memory session has shut down"). Typed failures reject with the same instance. Any `run*` call outside `src/effect/` fails `npm run check`.

3. **Errors are `Data.TaggedError` with a `message` field**, defined in the module that raises them. `Data` costs ~3 ms to load against ~46 ms for `Schema`. The message text is the existing user-visible text, so `assert.rejects(..., /text/)` keeps passing. Where callers depend on an existing error class (`DatabaseCorruptionError`, `code` properties), the class stays. Outcomes shown to the model or user (`{ success: false, message }`, consolidation `deferred`, child exit code 143) stay values, not errors.

4. **Time goes through `Clock`.** Effect code uses `Effect.sleep`, `Effect.timeout`, `Schedule` and `Clock.currentTimeMillis`. Modules that accept `now` / `setTimeoutFn` options keep them and provide them with `withTimeSeams` (`src/effect/clock.ts`), which builds a `Clock` from the injected functions. Tests keep driving time exactly as before. Raw `setTimeout`/`setInterval` in a file that imports `effect/*` fails `npm run check`.

5. **A shared budget is one deadline.** Flush and consolidation compute the deadline once from `Clock` and pass the remaining time down. Never chain per-step `Effect.timeout` calls for one budget. `Effect.timeout` failures are mapped to the existing messages (for example "timed out after 60000ms").

6. **Cancellation is data; interruption is cleanup. The watchdog owns child timeouts.** The child-process watchdog already enforces `timeoutMs` and returns a killed/coded result that callers turn into messages. Pass the remaining budget as `timeoutMs` and never wrap the child runner in `Effect.timeout`; `Effect.timeout` is for waits with no watchdog (lock polling, drains, provider completions). A user abort of a child-process prompt is passed in as a cancel request: the runner writes the watchdog cancel file and still returns the process result (exit code 143), as today. Interruption (timeout, runtime disposal) runs the same cancel through an `Effect.callback` cleanup that waits for the child for at most the existing watchdog grace period. The fiber's signal is never forwarded to `pi.exec`, which would bypass the watchdog's process-group kill. When wrapping a cancellable Promise API (provider completions), pass the Effect-provided `AbortSignal` through.

7. **One runtime per extension instance, built lazily.** `src/effect/runtime.ts` creates one `ManagedRuntime` per call of the extension factory (never at module level; reload and `/new` would share or leak it). Layer construction allocates objects and registers finalizers only; it does no I/O, because a failed layer build stays cached for the runtime's life and the lazy-startup tests require zero opens on a cold shutdown. At the end of the migration only `src/index.ts` registers `session_shutdown` (wave 2 keeps the existing registrations in `background-review.ts` and `session-flush.ts` untouched, because flush-before-close ordering depends on them; wave 3 moves them into `index.ts` and adds a check rule). Disposal runs last in that handler, is idempotent, and every finalizer is bounded by a named timeout so quitting Pi cannot hang. Calls that race shutdown see the existing "database closed" error, not "ManagedRuntime disposed".

8. **Background work belongs to the runtime.** Fire-and-forget promises (overflow sweeps, project-bind sweeps, deferred indexing, in-flight reviews) become fibers of a `TaskOwner` with a bounded drain. Wave-2 slices create one owner per instance next to their existing state objects; wave 3 passes the runtime's owner in. This is a stated behavior change: a sweep still running at shutdown is interrupted (its child receives the cancel request) instead of outliving the session.

9. **Lock connections are owned per runtime (#335).** The runtime closes the lock-coordinator connections it opened, retrying pending releases first. It never calls the process-wide `closeHandles()`, which would close another live session's connection in SDK hosts.

10. **Child processes get a smaller runtime.** Every review or consolidation child loads the extension again. When `isMemoryChildProcess()` holds, the runtime omits session indexing and backfill.

11. **Wave-2 programs need no services.** A slice's Effect programs have no context requirements (`R = never`): they own their state the way the module does today, so `runAbortable` and `TaskOwner` (which run on the default runtime) can execute them. Wave 3 adds a runtime-aware runner in `src/effect/runtime.ts` for programs that need the per-instance services. No facade may `Effect.provide` a layer that opens a resource; that would build a new database or lock connection per call.

12. **During the migration, modules consume each other only through their existing exports.** A slice may export Effect programs for its own use and for the final runtime wiring, but no slice imports another slice's new Effect exports until the integration step. Each file has exactly one owning slice.

## Risks / Trade-offs

- [Startup time] Measured with Pi's real jiti loader (median of 5 fresh processes): the extension imports in ~329 ms; the core Effect subpaths add ~25 ms. Gate: at most +15%. `effect/Schema`, `effect/Config` and the barrel are banned by `npm run check`.
- [Subtle ordering in lock, abort and shutdown paths] Existing tests run unmodified (`git diff --diff-filter=MDR <base> -- tests/` must be empty). The panel listed per-slice traps; each slice brief carries them.
- [Facades outlive the migration] Exported Promise functions that only tests use are recorded in `tasks.md`; a follow-up change moves those tests to the Effect APIs and deletes the facades.
- [Contributor learning curve] Effect appears only in orchestration modules. Golden modules and a v3→v4 crib in `AGENTS.md`. Plain TypeScript stays plain.
- [Open contributor PRs] Several touch migrated modules and will need a rebase; maintainers help.
- [Package size] `effect` adds ~16 MB to installs. It has no dependencies of its own.

## Migration Plan

Each slice is one commit on `refactor/effect` and passes its own gate before the next wave starts: `npm run check`, the slice's test files, `git diff --diff-filter=MDR <base> -- tests/` empty.

| Wave | Slice | Files | Reason it moves |
|---|---|---|---|
| 0 | foundation | `src/effect/{boundary,clock}.ts`, `scripts/check-effect-conventions.mjs` | shared runner, clock, gates |
| 1 | exemplar: mutation lock | `src/store/markdown-mutation-lock.ts` | poll-with-deadline, scoped lease, typed timeout; golden module for later slices |
| 2 | child process + model chain | `src/handlers/pi-child-process.ts`, `src/handlers/review-memory-ops.ts` | timeouts, cancellation, fallback chain |
| 2 | review + correction | `src/handlers/background-review.ts`, `src/handlers/correction-detector.ts` | in-flight tracking, bounded shutdown, transport fallback |
| 2 | flush | `src/handlers/session-flush.ts` | shared deadline across transports |
| 2 | consolidation | `src/handlers/auto-consolidate.ts` | rounds under one deadline, lock wait |
| 2 | background indexing | `src/handlers/session-backfill.ts`, `src/handlers/session-live-index.ts` | deferred scheduling, coalescing, bounded drain |
| 2 | initialization | `src/memory-initialization.ts` | single-flight init with per-waiter abort |
| 3 | runtime | `src/effect/runtime.ts`, `src/index.ts` | per-instance runtime, background fibers, lock connections, shutdown order |

Rollback: revert the merge commit. No data, format or config migration is involved.

## Open Questions

None.
