# Pi Hermes Memory Extension

## Project Overview

This is a Pi coding agent extension that brings Hermes-style persistent memory and a learning loop to any Pi user. After `pi install`, users get persistent memory across sessions, a background learning loop, and session-end flush.

**v0.1 is complete** (119 tests, v0.1.0 tagged). Current work is **v0.2: Skills + Smart Curation** — see `docs/0.2/TASKS.md`.

## Architecture

- **Language**: TypeScript (loaded via jiti, no compilation needed at runtime)
- **Runtime**: Pi extension API (`@earendil-works/pi-coding-agent`)
- **Storage**: Two markdown files (`MEMORY.md`, `USER.md`) in `~/.pi/agent/memory/`
- **Entry point**: `src/index.ts` — registers tools, event handlers, and commands

## Key Files

| File | Purpose |
|---|---
| `src/index.ts` | Extension entry point — wires all components together |
| `src/types.ts` | Shared TypeScript interfaces + `getMessageText()` helper |
| `src/constants.ts` | Prompts, defaults, delimiter |
| `src/store/memory-store.ts` | Core `MemoryStore` class — CRUD, persistence, frozen snapshot |
| `src/store/content-scanner.ts` | `scanContent()` — injection/exfiltration detection |
| `src/tools/memory-tool.ts` | `registerMemoryTool()` — LLM tool definition |
| `src/handlers/background-review.ts` | `setupBackgroundReview()` — learning loop via `pi.exec` |
| `src/handlers/session-flush.ts` | `setupSessionFlush()` — pre-compaction/shutdown flush |
| `src/handlers/insights.ts` | `registerInsightsCommand()` — `/memory-insights` command |
| `PLAN.md` | Full v0.1 implementation plan with Hermes source file reference map |
| `docs/ROADMAP.md` | Full roadmap with Hermes competitive analysis + gap analysis |
| `docs/0.2/TASKS.md` | v0.2 task breakdown — Skills + Smart Curation |
| `.github/workflows/publish.yml` | Release gate → npm publish (OIDC trusted publishing) → GitHub Release |
| `.github/workflows/release.yml` | One-dispatch release: bump, promote changelog, tag, publish |

## Design Decisions

1. **Frozen snapshot** — Memory is injected into system prompt once at session start, never mutated mid-session (preserves Pi's prompt caching)
2. **Atomic writes** — Temp file + `fs.rename()` for crash safety
3. **`pi.exec()` for background review** — Stays within Pi's intended extension API
4. **`§` delimiter** — Same as Hermes for consistency
5. **No SQLite** — Pi has its own `SessionManager`, we read from it directly

## Hermes Source Reference

The implementation is ported from the Hermes agent harness. See `PLAN.md` → "Hermes Source File Reference Map" for exact files and line ranges to read.

## Roadmap & Task Tracking

- **Roadmap**: `docs/ROADMAP.md` — full roadmap with Hermes competitive analysis, gap analysis, and phased plan (v0.1 → v0.5 → v1.0)
- **v0.1 tasks** (complete): `docs/0.1/TASKS.md`
- **v0.2 tasks** (current): `docs/0.2/TASKS.md` — Skills, auto-consolidation, correction detection, tool-call-aware nudge

**Workflow:**
1. Pick a task from `docs/0.2/TASKS.md`
2. Mark it `[~]` (in progress)
3. Implement it
4. Mark it `[x]` (done) with the commit hash
5. Move to the next task

**Before starting any work, read `docs/0.2/TASKS.md` to see what's next.**

## Development

```bash
# Type check
npm run check

# Test locally
pi -e ./src/index.ts
```

## Effect

Effect v4 (`effect`, pinned) is used only where a module needs a timeout or deadline, a retry schedule, interruption, scoped release of a resource, or structured concurrency. Synchronous code stays plain TypeScript: SQLite access, config, paths, project detection, prompt building, the content scanner and parsers. Design and rationale: `openspec/changes/migrate-to-effect/design.md` (archived to `openspec/changes/archive/` once merged).

`node_modules/effect/AGENTS.md` and `node_modules/effect/src` are the API reference. Never use an API you have not found there. This repo deviates from that guide:

| The Effect guide says | This repo does | Why |
|---|---|---|
| `import { Effect } from "effect"` | `import * as Effect from "effect/Effect"` | the barrel adds ~90 ms to every Pi start |
| `Schema.TaggedError` for errors | `Data.TaggedError` with a `message` field | `effect/Schema` costs ~46 ms to load; `Data` ~3 ms |
| `Schema` for all parsing, `effect/Config` | existing config reader | same load cost |
| `Effect.runPromise` at the edge | `runAbortable(effect, signal)` from `src/effect/boundary.ts` | rejects with the caller's abort reason, not "All fibers interrupted" |
| `Effect.runSync` for sync callers | never | it throws at runtime once anything async appears below it |
| services for everything | `Context.Service` only for state or resources; plain `Effect.fn` otherwise | less code to learn |
| `@effect/vitest` | `node:test` under tsx | existing suite |

Rules (`npm run check` enforces the mechanical ones):

- Name reusable functions with `Effect.fn("module.name")`. Do not write functions that only return `Effect.gen(...)`.
- Time goes through `Clock`: `Effect.sleep`, `Effect.timeout`, `Schedule`. No `setTimeout`/`setInterval` in a file that imports `effect/*`. If a module takes `now` / `setTimeoutFn` options for tests, keep them and wrap the program with `withTimeSeams` from `src/effect/clock.ts`.
- One budget is one deadline: compute it once from `Clock` and pass the remaining time down. Map `Effect.timeout` failures to the existing message text.
- Expected failures are `Data.TaggedError` values in the error channel. Results shown to the model or user (`{ success: false, message }`, "deferred", exit code 143) stay values.
- Every retry has a bound (`Schedule.recurs` or `Schedule.upTo`) and a test that proves it.
- Every resource is acquired with `Effect.acquireRelease` or a scoped service, and every finalizer has a time limit. Shutdown must never hang Pi.
- Child-process cancellation goes through the watchdog cancel file. Never pass a fiber's `AbortSignal` to `pi.exec`.
- Only `src/effect/` builds layers or runtimes and calls `Effect.run*`. Elsewhere use `runAbortable` for a call and a `TaskOwner` (`makeTaskOwner()` in `src/effect/boundary.ts`) for background work; never leave a promise unowned with `void`.
- The child-process watchdog owns child timeouts: pass the remaining budget as `timeoutMs`, never wrap the child runner in `Effect.timeout`.
- No `any` or `as` casts to silence an Effect type error; the error usually means the shape is wrong.
- No unstable or experimental Effect APIs (`@stability unstable`/`experimental` in the source JSDoc).

Golden modules to copy from: `src/effect/boundary.ts`, `src/effect/clock.ts`, `src/store/markdown-mutation-lock.ts`.

Effect v3 habits that do not compile here: `Effect.catchAll` → `Effect.catch`; `Context.Tag` / `Effect.Service` → `Context.Service`; `Effect.either` → `Effect.result`; `Effect.zipRight` → `Effect.andThen`. Check `node_modules/effect/src` before trusting any name from memory.

## Releasing

Releases are automated — do not `npm publish` by hand. **Actions → Prepare release → Run workflow** bumps `package.json`, promotes the CHANGELOG's `[Unreleased]` section, commits to `main`, pushes the tag, and runs the publish pipeline (gate → npm via OIDC trusted publishing → GitHub Release). Full details, recovery paths, and the npm trusted-publisher setup: `docs/PUBLISHING.md`.

## Installation (for users)

```bash
pi install npm:pi-hermes-memory

# or from git
pi install git:github.com/chandra447/pi-hermes-memory
```
