## Why

`/memory-consolidate` can report success after moving a global failure into the active project. The direct prompt suggests `replace`, which can reject a shorter paraphrase. Removing and adding instead avoids that rejection but can change the scope, reset the creation date or duplicate the category tag.

The shared failure file can contain identical lessons for several projects. The model sees their text, not their scope. Hermes should separate them before asking for edits.

Tier: full (T2), proposal only. Not breaking. See the [reproduction](https://github.com/chandra447/pi-hermes-memory/pull/390#issuecomment-8267036009) and [maintainer feedback](https://github.com/chandra447/pi-hermes-memory/pull/390#issuecomment-8267468990).

## What Changes

- Ask for removals and additions in direct consolidation without weakening replacement safeguards.
- Consolidate global failures and each project's failures independently. Restrict each request and its atomic edits to one scope. Preserve the oldest source date per merge and avoid adding a second category tag.
- Share one failure-target timeout. Keep successful edits and report which scopes failed or never started.
- Never retry a scoped request through an unscoped child, even after a provider failure. The child could change other projects or repeat completed work.

## Capabilities

`consolidation` owns requests and results, `memory-store` enforces scope and metadata, and `background-review` defines the exception to ordinary failure attribution. `extension-lifecycle` owns shared prompt definitions in the code map; no lifecycle change is proposed.

## Out of scope

No changes to configuration, credential scanning, tools, storage formats, dependencies, ordinary review, flush, correction capture, forced subprocess runs or policy-only automatic overflow sweeps. No migration of existing entries.
