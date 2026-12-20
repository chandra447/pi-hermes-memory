# AGENTS.md

Pi extension that gives the agent persistent memory, session search, skills and a background learning loop.
TypeScript, loaded from source by jiti on every Pi start. There is no build step. Entry point: `src/index.ts`.
Storage is Markdown files plus SQLite FTS5 (`node:sqlite` or `bun:sqlite`). Behavior is specified under `openspec/specs/`.

## Commands

```bash
npm run check                         # tsc --noEmit; must pass
npm run check:min-sdk                 # type-check against the oldest Pi SDK we support
npm run check:production              # pack, install without peers, load through Pi's jiti, run loopback completions
npm run check:spec                    # OpenSpec validation and repo gates; needs Node >= 22.20
npm test                              # whole suite, one tsx process per file; slow
npm test -- tests/store/memory-store.test.ts   # isolated single-file run
```

Run `npm run check` and the test files for the code you touched. Run `npm run check:spec` when you touch `openspec/`
or add a `src/` file.

## Contribution contract

Pick a tier by contract impact, not by commit type. Details and examples are in `website/content/contributing.mdx`.

| Tier | Use when | You add |
|---|---|---|
| T0 | docs, CI, chore, tests only; a refactor with existing tests untouched; a fix that restores behavior a requirement already states (cite `capability/requirement-slug` in the PR body) | nothing |
| T1 mini | observable behavior no requirement covers: message text, a default, an edge case, ordering | `proposal.md` plus one delta spec |
| T2 full | a new or changed tool, command, config key, file or storage format, migration, or runtime dependency; lock, timer or child-process design; BREAKING; three or more capabilities | T1 plus `design.md` and `tasks.md`; the proposal is approved before code |

Flow for T1 and T2: propose, specs, design, tasks, apply, archive.

1. Find your capability in `openspec/code-map.yaml`. Read only `openspec/specs/<capability>/spec.md`.
2. Run `npx -y @fission-ai/openspec@2.4.1 new change <slug>` and fill the artifacts as `openspec/config.yaml` describes.
   Set `x-tier: mini` or `x-tier: full` in the change's `.openspec.yaml`.
3. Write the failing test first, then the code. Check off tasks as you finish them.
4. Open the PR. Maintainers archive the change on merge.

Contributors never edit `openspec/specs/**` and never run `openspec archive`. Extend a capability with ADDED
requirements. MODIFIED, REMOVED and RENAMED deltas need maintainer approval.

## Hard invariants

- Frozen snapshot. Memory goes into the system prompt once at session start and never changes mid-session. This keeps
  Pi's prompt cache valid.
- Atomic writes. Write a temp file, then rename. Never write a memory file in place.
- The `§` delimiter (`\n§\n`) separates entries on disk. Do not change it.
- Lazy startup does no I/O. In lazy mode, extension load and `session_start` read no memory files and open no database.
  The first guarded call does that work.
- The Pi boundary is Promise-based. Tool handlers, event handlers and commands take and return Promises.
- Text that is stored, or injected into a prompt, passes `scanContent` and context fencing.
- Public API is frozen unless the change is BREAKING: tool names and parameters, commands, config keys and defaults,
  file formats, storage paths, and any message text a spec quotes.
- The code runs on macOS, Linux and Windows, under Node and Bun. Do not add a runtime dependency without a T2 change.

## Where things live

| Path | Holds |
|---|---|
| `src/index.ts` | Wires tools, events and commands; owns startup and shutdown order |
| `src/store/` | Memory, skill and session stores, SQLite drivers (`src/store/sqlite/`), content scanner, locks |
| `src/handlers/` | Event handlers and slash commands: background review, flush, indexing, consolidation |
| `src/tools/` | LLM tool definitions and their result views |
| `tests/` | Mirrors `src/`; one `*.test.ts` per module |
| `openspec/specs/` | One normative spec per capability (17 today) |
| `openspec/code-map.yaml` | Maps every `src/` file to exactly one capability. Add new files here |
| `scripts/` | Release and check scripts. `ensure-dev.mjs` is the only one that ships in the package |
| `website/` | Fumapress documentation site, deployed to GitHub Pages. Pages are `website/content/*.mdx`; not shipped in the package |
| `mise.toml` | Optional task shortcuts (`mise run check`, `mise run test -- <files>`, `mise run docs`) |

Specs are normative and the README explains. If a README claim has no backing requirement, add the requirement or cut
the claim.

## Testing rules

- Existing assertions are the behavior contract. A refactor adds tests and never edits or deletes an existing assertion.
- A fix ships a test that fails before the change and passes after.
- Tests use temp directories. They never write to the real home directory or to this repo's `.agents/`.
- Tests make no external network calls.
- `npm test -- <files>` runs each file via `scripts/run-tests.mjs` in its own process and temporary home. Use it instead of direct `tsx` for storage tests.

## Releasing

Releases are automated. Do not `npm publish` by hand. **Actions → Prepare release → Run workflow** bumps `package.json`,
promotes the CHANGELOG's `[Unreleased]` section, commits to `main`, pushes the tag, and runs the publish pipeline (gate,
npm via OIDC trusted publishing, GitHub Release). Recovery paths and trusted-publisher setup: `docs/PUBLISHING.md`.

## Effect

Use the real `.ts` filenames for relative imports in `src/`. Pi loads these files directly. A `.js` suffix makes jiti probe for missing files on each startup.

Effect v4 (`effect`, pinned) is used only where a module needs a timeout or deadline, a retry schedule, interruption, scoped release of a resource, or structured concurrency. Synchronous code stays plain TypeScript: SQLite access, config, paths, project detection, prompt building, the content scanner and parsers. See `openspec/changes/archive/2026-12-20-migrate-to-effect/design.md` for the design.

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


## Do not

- Edit `openspec/specs/**`, `.github/**`, `scripts/` or lockfiles without a maintainer asking for it.
- Commit anything under `.agents/skills/` except `openspec/`, `openspec-*/` and `contributing-to-pi-hermes-memory/`.
- Edit `CHANGELOG.md` outside the `[Unreleased]` section.
