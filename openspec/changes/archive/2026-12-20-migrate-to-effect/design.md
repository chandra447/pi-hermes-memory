## Context

Pi loads TypeScript through jiti on every start. Event handlers, commands and tools use Promises. The extension can run in several SDK sessions in one process. They share SQLite lock handles, but each session owns its background work.

## Goals / Non-Goals

Use Effect 4.2.1 for async deadlines, cancellation, retries and cleanup. Preserve all existing Promise exports, injected clocks, user messages, file formats and lazy startup. Synchronous SQLite and filesystem operations, parsers and prompt builders stay plain TypeScript. No data migration is required.

## Decisions

- `src/effect/boundary.ts` runs self-contained programs. Caller cancellation propagates the caller's reason. Shutdown interruption maps to the closed-session error. Expected user outcomes such as a deferred consolidation remain values.
- An extension instance owns its overflow sweeps through `makeTaskOwner`. Closing the owner interrupts the fibers and signals the consolidator. Interrupted episodes remain eligible for a later session. A separate ManagedRuntime would duplicate lifetime management since these programs have no service requirements.
- Keep the review and flush shutdown handlers. The final handler in `src/index.ts` stops indexing, waits for initialization and cancels sweeps before closing storage. Release shared lock handles only after the last session ends. Never close an active lease underneath its owner.
- Use `Clock.currentTimeMillis` for elapsed budget checks. A single deadline covers all fallback attempts and consolidation rounds. Use `withTimeSeams` for injected clocks and delayed indexing callbacks. Drain timers use the default clock. The watchdog owns the subprocess timeout and cancellation file. Passing an abort signal to `pi.exec` could bypass process-group cleanup.
- The caller of `acquireMarkdownMutationLock` owns the returned lease. `withMarkdownMutationLock` scopes release to the supplied operation, including failures.
- Use Effect subpath imports to limit cold-start cost. The existing `node:test` suites exercise the public API and must pass unchanged.

## Risks / Trade-offs

A Promise that ignores cancellation may continue after its fiber exits. Check cancellation before updating overflow state. Test shutdown with concurrent sessions and verify the surviving session can still use its lock. Compare the median of five fresh Pi loader processes against the base on the same machine. The target is at most 15% overhead.

## Migration Plan

Start with the lock and boundary tests. Migrate transport, review, flush, consolidation, indexing and initialization independently behind their current exports. Run the entire suite together, including callers of those exports, then the minimum SDK and production install checks. Reverting the change restores the previous orchestration without rewriting user data.
