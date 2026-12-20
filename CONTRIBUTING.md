# Contributing

Thanks for helping. Humans and AI agents follow the same process. Agent-specific instructions are in `AGENTS.md`.

## Setup

You need Node 22.20 or newer (the runtime floor is 22.19, but the OpenSpec CLI needs 22.20) and a full git checkout.

```bash
git clone https://github.com/chandra447/pi-hermes-memory.git
cd pi-hermes-memory
npm ci
npm run check
npm test -- tests/store/memory-store.test.ts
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

## Worked example — a cancellable retry

Suppose a background task should retry when a second Pi session holds a write lock. Start with [OpenSpec](https://openspec.dev/) and find the affected module in [the code map](openspec/code-map.yaml). Read its current requirements and check for a pending change under `openspec/changes/`. A new retry timer falls under T2.

```bash
npx -y @fission-ai/openspec@2.4.1 new change retry-background-write
npx -y @fission-ai/openspec@2.4.1 status --change retry-background-write
```

In the proposal, specify which error is retryable, the total time budget and what callers see when it expires. In the design, name the session that owns the task and describe what releases the lock. Add a scenario to the capability delta, for example

```markdown
## ADDED Requirements

### Requirement: Stop pending retries on shutdown
The extension SHALL cancel a pending background write retry when its session closes.

#### Scenario: Shutdown during a retry delay
- **WHEN** the session closes while a write waits to retry
- **THEN** no further write starts and a second session can acquire the lock
```

Run `npx -y @fission-ai/openspec@2.4.1 validate retry-background-write --strict`. After proposal approval, write the failing test. Drive the delay through the injected clock. Assert the attempt count, the returned error and the second session’s ability to write.

### Implementing the change with Effect

Read the [Effect RFC](docs/rfcs/0001-effect.md), the [repository conventions](AGENTS.md#effect) and the installed `node_modules/effect/AGENTS.md`. Use the version pinned in `package.json`. The following files show the patterns in use.

| Concern | Pattern | Example |
|---|---|---|
| Pi calls a tool | Keep the Promise interface and pass the caller’s signal to `runAbortable` | [Promise boundary](src/effect/boundary.ts) |
| A retry needs a delay | Import `effect/Effect` directly, use `Effect.sleep` and bound attempts and elapsed time | [Clock and test seams](src/effect/clock.ts) |
| A write needs a lock | Use the existing scoped helper so errors and cancellation release the lease | [Markdown lock](src/store/markdown-mutation-lock.ts) |
| A task outlives a tool call | Assign it to a session owner and close the owner on shutdown | [Session initialization](src/memory-initialization.ts) |

Keep pure transformations in plain TypeScript. Run `npm test -- tests/effect/*.test.ts` and the tests for the changed module. For storage or loader changes also run `npm run check:production -- --upgrade` to exercise an installed upgrade and restart. Include the change slug, scenario names and test results in the PR.

## Checks before you open the PR

```bash
npm run check
npm test -- tests/store/memory-store.test.ts   # substitute the affected test files
npm run check:spec
```

Use `npm test -- <files>` for focused runs. Each file and its child processes get a temporary home, Pi agent directory and session directory. The runner removes them on exit. Direct `tsx` invocations bypass this protection.

The Node runner works on Windows, macOS and Linux. It runs all selected files even after a failure and lists failed files at the end. `TEST_TIMEOUT` sets the per-file timeout in seconds (default `120`, `0` disables it). CI runs the suite and the installed upgrade rehearsal on Linux and Windows.

Run `npm test` if you changed shared code such as `src/types.ts`, `src/config.ts` or `src/store/db.ts`. Run
`npm run check:min-sdk` if you changed anything that imports from Pi.

`npm run check:spec` validates every spec and change strictly, rejects a change without `proposal.md` or `x-tier`,
checks that every `src/` file is in the code map, and checks that code literals quoted in a spec still exist in
`src/`. Run it on Node 22.20 or newer.

## Documentation

User and contributor guides live in `website/content/` and publish to <https://chandra447.github.io/pi-hermes-memory/> on merge to `main`. The root README is a short overview that links there. When you change user-visible behavior, update the matching page in the same PR. Preview with `mise run docs` or `cd website && npm install && npm run dev`.

## Pull requests

- Use a conventional commit title such as `fix(store): verify a published write`.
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
