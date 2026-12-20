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
npx tsx --test tests/store/memory-store.test.ts   # one test file; run this while working
```

Run `npm run check` and the test files for the code you touched. Run `npm run check:spec` when you touch `openspec/`
or add a `src/` file.

## Contribution contract

Pick a tier by contract impact, not by commit type. Details and examples are in `CONTRIBUTING.md`.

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

Specs are normative and the README explains. If a README claim has no backing requirement, add the requirement or cut
the claim.

## Testing rules

- Existing assertions are the behavior contract. A refactor adds tests and never edits or deletes an existing assertion.
- A fix ships a test that fails before the change and passes after.
- Tests use temp directories. They never write to the real home directory or to this repo's `.agents/`.
- Tests make no external network calls.
- `tests/run-all.sh` runs each file in its own tsx process, so a test file cannot depend on another.

## Releasing

Releases are automated. Do not `npm publish` by hand. **Actions → Prepare release → Run workflow** bumps `package.json`,
promotes the CHANGELOG's `[Unreleased]` section, commits to `main`, pushes the tag, and runs the publish pipeline (gate,
npm via OIDC trusted publishing, GitHub Release). Recovery paths and trusted-publisher setup: `docs/PUBLISHING.md`.

<!-- Effect conventions: added by the Effect migration PR -->

## Do not

- Edit `openspec/specs/**`, `.github/**`, `scripts/` or lockfiles without a maintainer asking for it.
- Commit anything under `.agents/skills/` except `openspec/`, `openspec-*/` and `contributing-to-pi-hermes-memory/`.
- Edit `CHANGELOG.md` outside the `[Unreleased]` section.
