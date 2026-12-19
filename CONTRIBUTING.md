# Contributing

Thanks for helping. Humans and AI agents follow the same process. Agent-specific instructions are in `AGENTS.md`.

## Setup

You need Node 22.20 or newer (the runtime floor is 22.19, but the OpenSpec CLI needs 22.20) and a full git checkout.

```bash
git clone https://github.com/chandra447/pi-hermes-memory.git
cd pi-hermes-memory
npm ci
npm run check
npx tsx --test tests/store/memory-store.test.ts
```

Test from Pi with `pi -e ./src/index.ts`.

## Pick a tier

Behavior lives in `openspec/specs/`, one spec per capability. `openspec/code-map.yaml` tells you which spec owns which
`src/` file. The tier depends on what your change does to that contract, not on whether it is a `fix` or a `feat`.

| Tier | Use when | You add |
|---|---|---|
| T0 | Docs, CI, chore, tests only. A refactor that leaves existing tests untouched. A fix that restores behavior a requirement already states. | Nothing. For a fix, cite `capability/requirement-slug` in the PR body. |
| T1 mini | Observable behavior no requirement covers: message text, a default, an edge case, ordering. | `openspec/changes/<slug>/` with `proposal.md` and one delta spec. |
| T2 full | A new or changed tool, command, config key, file or storage format, or migration. A new runtime dependency. Lock, timer or child-process design. BREAKING changes. Three or more capabilities. | T1, plus `design.md` and `tasks.md`. Open an issue or a proposal-only PR first. Wait for approval before you write code. |

If you are unsure, open the PR as T1. The maintainer will move it.

## Start a change (T1 and T2)

```bash
npx -y @fission-ai/openspec@2.4.1 new change <slug>
```

1. Fill `proposal.md`, the delta under `specs/<capability>/spec.md`, and for T2 `design.md` and `tasks.md`. The rules in
   `openspec/config.yaml` apply to each artifact.
2. Add `x-tier: mini` or `x-tier: full` to the change's `.openspec.yaml`.
3. Extend behavior with `## ADDED Requirements`. A requirement must stay at or under 500 characters.
4. Write the failing test first. Each scenario maps to one test.
5. Do not edit `openspec/specs/**` and do not archive. Maintainers archive after merge.

A change that sets `skip_specs: true` must also set `x-skip-reason: <why>` in `.openspec.yaml`.

## Checks before you open the PR

```bash
npm run check
npx tsx --test <the test files for the code you touched>
npm run check:spec
```

Run `npm test` if you changed shared code such as `src/types.ts`, `src/config.ts` or `src/store/db.ts`. Run
`npm run check:min-sdk` if you changed anything that imports from Pi.

`npm run check:spec` validates every spec and change strictly, rejects a change without `proposal.md` or `x-tier`,
checks that every `src/` file is in the code map, and checks that code literals quoted in a spec still exist in
`src/`. Run it on Node 22.20 or newer.

## Pull requests

- The PR title is a conventional commit: `fix(store): ...`, `feat(config): ...`, `docs: ...`.
- Fill in the PR template. It asks for the tier, the capabilities touched and the checks you ran.
- Add a line to `[Unreleased]` in `CHANGELOG.md` for any user-visible change.
- Keep one concern per PR.

AI-assisted contributions are welcome. You are the author. Read the diff, run the checks above yourself, and say in the
PR template which tool helped.

## Maintainer review rules

These are enforced by review, not by CI.

- MODIFIED, REMOVED and RENAMED deltas need maintainer approval. Contributors extend with ADDED.
- `skip_specs: true` needs a maintainer to accept the reason.
- A T2 change needs an approved proposal before the code PR.
- A refactor must not edit or delete an existing test assertion.
- A new runtime dependency needs a T2 change.
- Maintainers archive each change after merge.

Security issues go through `SECURITY.md`, not a public issue.
