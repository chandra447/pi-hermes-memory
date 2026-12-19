## Context

Pi loads the extension from TypeScript source through jiti on every start and talks to it only through Promise-based callbacks: event handlers, tool `execute`, and command handlers. The codebase (~19k lines) mixes pure logic with hand-written concurrency: lock coordination across processes, child-process model calls with watchdogs, deadline-bound consolidation rounds, background indexing that must drain on shutdown, and SQLite handles shared between them. The test suite (63 files, `node:test` under tsx) exercises the exported Promise APIs directly and is the safety net for this refactor.

## Goals / Non-Goals

**Goals:**

- Every side-effecting operation is an Effect program with its failures in the type signature.
- Every resource (database handle, lock, child process, timer, watcher) is acquired in a `Scope` and released on success, failure, interruption and extension shutdown.
- Timeouts, deadlines and retries use `Effect.timeout`, `Clock` and `Schedule` instead of hand-rolled timer arithmetic.
- Contributors and coding agents extend the code through small services and typed errors, following one convention.

**Non-Goals:**

- Changing user-visible behavior, configuration, tool or command surfaces, file formats or storage paths.
- Replacing `node:test` with `@effect/vitest` (existing tests stay unchanged; new tests may use plain `node:test` with `Effect.runPromise`).
- Replacing the SQLite driver layer with `effect/sql`. The two drivers (`node:sqlite`, `bun:sqlite`) stay; Effect wraps them.
- Wrapping pure functions in Effect.

## Decisions

1. **Promise facades at the boundary.** Each migrated module exports Effect programs (for use by other migrated code) and keeps its existing Promise exports as thin facades (`Effect.runPromise(program)`). Rationale: tests and `index.ts` keep working during a parallel, module-by-module migration, and the Pi API cannot change. Alternative considered: one big switch of all callers to Effect at once; rejected because it cannot be split across independent pull requests or reviewers.
2. **Errors keep their messages.** `Schema.TaggedError` subclasses extend `Error`; `Effect.runPromise` rejects with the original failure, so a facade that fails with `new StoreError({ message })` still satisfies `assert.rejects(..., /message/)`. Where a caller depends on a specific error class or property, the facade maps the tagged error to it.
3. **Subpath imports.** The `effect` barrel costs ~90 ms to import; the subpaths this codebase needs cost ~25–50 ms total. `scripts/check-effect-imports.mjs` fails `npm run check` on barrel imports.
4. **Extension runtime.** `index.ts` owns one `ManagedRuntime` per registered extension instance, built from the layers of the services it uses, and disposes it on `session_shutdown`. Disposal closes every scoped resource, which fixes connections left open on reload (#335).
5. **Services only where they pay.** `Context.Service` with a static `layer` for modules that own state or resources (database manager, lock coordinator, child-process runner, session indexer) or need a test double. Everything else is plain `Effect.fn` functions.
6. **Synchronous APIs stay synchronous.** Functions that are synchronous today (config parsing, path resolution, some store reads used in prompt building) keep synchronous signatures; internally they may use `Effect.runSync` over Effect code that has no asynchronous steps, or remain plain code when no effect is involved.

## Risks / Trade-offs

- [Startup time grows] → Subpath imports, measured with `scripts/benchmark-memory-startup.mjs`; budget +60 ms over the baseline.
- [Subtle ordering or timing changes in lock and shutdown paths] → Existing tests run unchanged; the lock, recovery, backfill and lifecycle suites cover these paths. Any test that has to change is a behavior change and is called out in review.
- [Contributor learning curve] → Conventions in `AGENTS.md`, small services, and plain TypeScript kept for pure logic.
- [Open PRs conflict] → Maintainers rebase or re-apply small contributor PRs with credit.

## Migration Plan

One pull request, built from parallel per-subsystem slices landed onto `refactor/effect`:

| Slice | Files |
|---|---|
| store-core | `memory-store`, `markdown-mutation-lock`, `atomic-lock-coordinator`, `canonical-storage-path`, `recovery-maintenance`, `standing-instructions` |
| store-sqlite | `db`, `sqlite-memory-store`, `sqlite/*`, `schema`, `memory-lookup`, `overflow-episodes` |
| sessions | `session-indexer`, `session-search`, `session-anchor-search`, `session-live-index`, `session-backfill`, `index-sessions` |
| llm | `pi-child-process`, `review-memory-ops`, `background-review`, `correction-detector`, `learn-memory` |
| consolidation | `auto-consolidate`, `session-flush`, `auto-consolidation-warning` |
| skills | `skill-store`, `skill-tool`, `skills-command` |
| platform | `config`, `project`, `paths`, `extension-root-migration`, `project-memory-migration`, `memory-initialization`, `lifecycle-timing` |
| surface | `index`, tools, remaining commands |

Rollback: revert the merge commit; no data or format migration is involved.

## Open Questions

None.
