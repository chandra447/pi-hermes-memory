---
name: contributing-to-pi-hermes-memory
description: Use when changing code, specs or docs in the pi-hermes-memory repo. Covers choosing a tier (T0, T1, T2), starting and filling an OpenSpec change, finding the right spec and tests through openspec/code-map.yaml, the checks to run before a PR, and the reasons maintainers reject PRs.
---

# Contributing to pi-hermes-memory

Read `AGENTS.md` for the invariants and `website/content/contributing.mdx` for the human version of this process. This skill is the short path.

## Changing async code

Read the Effect section of `AGENTS.md` and the installed `node_modules/effect/AGENTS.md`. Follow `src/store/markdown-mutation-lock.ts` for polling and lease release. Use `src/effect/boundary.ts` for Promise callbacks and tracked background work. Preserve injected clocks and test cancellation during the operation. For child prompts the watchdog owns the timeout. Run `npm run check` and the tests of both the module and its callers.
## 1. Find the capability

1. Open `openspec/code-map.yaml`. Find the `src/` file you will touch. Its key is the capability.
2. Read only `openspec/specs/<capability>/spec.md`. Do not load the other specs.
3. A new `src/` file must be added to the code map under one capability, or `npm run check:spec` fails.

## 2. Decide the tier

Decide by contract impact, not by `fix` or `feat`.

- T0, no change folder: docs, CI, chore, tests only. A refactor that leaves existing tests untouched. A fix that restores
  behavior a requirement already states. Cite `capability/requirement-slug` in the PR body.
- T1 mini: observable behavior no requirement covers (message text, a default, an edge case, ordering). One delta.
- T2 full: new or changed tool, command, config key, file or storage format, or migration. A new runtime dependency.
  Lock, timer or child-process design. BREAKING. Three or more capabilities. Get the proposal approved before code.

## 3. Start and fill a change (T1, T2)

```bash
npx -y @fission-ai/openspec@2.4.1 new change <slug>
```

- Set `x-tier: mini` or `x-tier: full` in `openspec/changes/<slug>/.openspec.yaml`.
- `proposal.md` needs Why (first sentence is the user-visible effect), What Changes, the capabilities touched, and Out of scope.
- Put deltas in `specs/<capability>/spec.md`. Use `## ADDED Requirements`. MODIFIED, REMOVED and RENAMED need maintainer approval.
- A requirement stays at or under 500 characters. Put examples in scenarios. Scenario names are unique within a spec.
- Describe behavior only: tool names, config keys, messages, files. Never name functions or classes.
- T2 also needs `design.md` and `tasks.md`. Every task states its own verification command. The first task is the failing test.
- Do not edit `openspec/specs/**`. Do not run `openspec archive`. `skip_specs: true` needs `x-skip-reason`.
- `openspec/config.yaml` holds the per-artifact rules. The `openspec-*` skills in this folder walk through each step.

## 4. Write the code and the test

- Write the failing test first. Each scenario maps to one test.
- Tests live in `tests/`, mirroring `src/`. Run one file: `npx tsx --test tests/store/memory-store.test.ts`.
- Use temp directories. Never write to the real home directory or to this repo's `.agents/`.
- A refactor never edits or deletes an existing assertion. Those assertions are the behavior contract.
- Keep the invariants in `AGENTS.md`: frozen snapshot, atomic writes, the `§` delimiter, no I/O at lazy startup, a
  Promise-based Pi boundary, `scanContent` on anything stored or injected.

## 5. Checks before the PR

```bash
npm run check
npx tsx --test <test files for the code you touched>
npm run check:spec        # needs Node >= 22.20
```

Also run `npm run check:min-sdk` when you change code that imports from Pi, and `npm test` when you change shared code.

## 6. Open the PR

- Title is a conventional commit, such as `fix(store): reject empty entries`.
- Fill the PR template: tier, capabilities touched, checks run, AI assistance.
- Add a line under `[Unreleased]` in `CHANGELOG.md` for a user-visible change.

## Common review rejections

- A behavior change with no change folder, where no requirement states the new behavior.
- A requirement edited under MODIFIED when ADDED would do, or a requirement grown past 500 characters.
- A message, config key, tool name or storage path changed without a BREAKING proposal.
- An existing test assertion edited in a refactor.
- A new `src/` file missing from `openspec/code-map.yaml`.
- A string quoted in a spec removed from `src/` (SPEC-006 fails).
- A new runtime dependency, or a write that is not atomic, or I/O added to lazy startup.
- Edits to `openspec/specs/**`, `.github/**` or `scripts/` that nobody asked for.
- Personal skills or `skills-lock.json` committed under `.agents/`.
