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

Side-effecting code (file and SQLite I/O, locks, child processes, model calls, timers, retries, consolidation, review, flush) is written with [Effect](https://effect.website) v4. Pure code (content scanner, parsers, FTS query builder, prompt text builders) stays plain TypeScript; wrapping pure functions in Effect adds nothing.

Before writing any Effect code, read `node_modules/effect/AGENTS.md` completely and follow its links when needed. For APIs it does not cover, search `node_modules/effect/src`. Never invent an API; never use `any` or `as` casts to silence an Effect type error.

Conventions:

- **Subpath imports only**: `import * as Effect from "effect/Effect"`, never `from "effect"`. The barrel costs ~90 ms on every Pi start. `npm run check` enforces this.
- **Functions**: `Effect.fn("Module.function")` for named operations, `Effect.fnUntraced` in hot paths. No functions that only wrap `Effect.gen`.
- **Errors**: `Schema.TaggedError` per domain, defined next to the module that raises it, with a `message` field. Recover with `Effect.catchTag`. Expected failures go in the error channel, never `throw`.
- **Time**: `Effect.sleep`, `Effect.timeout`, `Schedule` and `Clock`. No raw `setTimeout`/`setInterval` in Effect code; Effect already splits timers above Node's 2³¹−1 ms limit.
- **Resources**: `Effect.acquireRelease` / `Scope` for anything that must be closed (database handles, locks, child processes, watchers), so interruption and shutdown always release them.
- **Services**: `Context.Service` with a static `layer` when a module owns state or a resource, or needs a test double. Plain `Effect.fn` functions otherwise.
- **The Pi boundary is Promise-based.** Pi calls event handlers, tool `execute` and command handlers with Promises. Convert there, and only there, with `Effect.runPromise` (or the extension's `ManagedRuntime`). Exported Promise functions are facades over Effect programs and keep their existing signatures, result shapes and error messages. Never call `runPromise` inside Effect code.

## Releasing

Releases are automated — do not `npm publish` by hand. **Actions → Prepare release → Run workflow** bumps `package.json`, promotes the CHANGELOG's `[Unreleased]` section, commits to `main`, pushes the tag, and runs the publish pipeline (gate → npm via OIDC trusted publishing → GitHub Release). Full details, recovery paths, and the npm trusted-publisher setup: `docs/PUBLISHING.md`.

## Installation (for users)

```bash
pi install npm:pi-hermes-memory

# or from git
pi install git:github.com/chandra447/pi-hermes-memory
```
