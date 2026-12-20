# RFC 0001 — Effect for session-owned asynchronous work

**Status** Accepted for the existing migration. **Scope** Pi Hermes Memory, Effect 4. **Decision record** [Archived OpenSpec design](../../openspec/changes/archive/2026-12-20-migrate-to-effect/design.md).

## The problem

Two Pi sessions can share a process and a database. One starts a background consolidation, another searches the same store, and the first session reloads while a model call is pending. The extension has to stop the first session’s work, preserve the caller’s cancellation reason, release the write lease and keep the second session usable. A timeout that only stops waiting leaves the underlying operation free to publish a late result.

## Decision

Use [Effect](https://effect.website/) where the extension owns a resource, a deadline, cancellation or concurrent work. Pi still calls ordinary Promise-returning handlers. Files, configuration and tool schemas stay independent of the runtime. Pure parsers, prompt construction and individual SQL statements stay in TypeScript.

| Failure mode | Implementation | Observable result |
|---|---|---|
| Two first calls race | [Shared initialization](../../src/memory-initialization.ts) | Both await one attempt. A later call can retry a failed attempt. |
| A model fallback gets a fresh timeout | [Review operations](../../src/handlers/review-memory-ops.ts) pass the remaining budget to each attempt | The fallback cannot restart the clock. |
| A write fails after acquiring its lease | [Scoped mutation lock](../../src/store/markdown-mutation-lock.ts) pairs acquisition and release | Another writer can proceed after cleanup. |
| A session closes during a sweep | [Task owner](../../src/effect/boundary.ts) interrupts its fibers, the runtime’s units of work | Other sessions keep their tasks. Interrupted work stays eligible for retry. |

The [Promise adapter](../../src/effect/boundary.ts) translates interruption back into the caller’s abort reason or the existing closed-session error. Expected outcomes such as a deferred consolidation remain ordinary values. A recoverable error needs a distinct type when a caller can act on it, for example retrying a busy database while leaving corruption to recovery.

## Alternatives considered

**Promises and AbortController throughout.** These fit Pi’s API and still work well at its boundary. Each operation would have to coordinate its own timer cleanup, cancellation propagation and shutdown ordering. We chose a shared implementation for those obligations.

**A single process-wide runtime.** This could share services across sessions. It would also require explicit separation of session lifetimes and shared resources. A small task owner per instance and a separate registry for shared SQLite handles give each resource a clear lifetime.

**Effect throughout the codebase.** Wrapping a parser or a synchronous SQLite statement adds a dependency to its callers without giving the operation a cancellation point. Keep those operations directly callable and independently testable.

## Costs and limits

- The pinned runtime adds package weight and a learning curve. Use subpath imports and measure the Pi loader when changing dependencies. Faster imports cannot be attributed to Effect alone.
- Interruption is cooperative. A Promise can ignore its signal. Check cancellation before publication and keep the subprocess watchdog responsible for terminating children.
- Synchronous SQLite work can still occupy Pi’s event loop. Worker isolation, bounded lock waits and batching address that separately. File verification and atomic publication remain storage responsibilities.

## How to evaluate a change

Start with the [contributor walkthrough](https://chandra447.github.io/pi-hermes-memory/contributing/#worked-example-a-cancellable-retry). Record observable behavior in [OpenSpec](../../openspec/specs/) and use the RFC for rationale. Exercise cancellation before and after acquisition, retry exhaustion, shutdown during work and a second active session. Use temporary storage for all tests.

```bash
npm run check
npm run check:spec
npx tsx --test tests/effect/*.test.ts tests/memory-initialization.test.ts
npm run check:production -- --upgrade
node scripts/benchmark-pi-loader.mjs . 5
```

Revisit this choice if the host provides equivalent session ownership, if a supported loader cannot run the pinned runtime, or if comparable measurements show a sustained startup regression. A replacement must preserve the same shutdown, cancellation and upgrade scenarios.
