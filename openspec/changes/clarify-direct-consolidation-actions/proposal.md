## Why

`/memory-consolidate` can report success after moving a global failure into the active project. The direct prompt suggests `replace`, which can reject a shorter paraphrase. Removing and adding instead avoids that rejection but can change the scope, reset the creation date or duplicate the category tag.

The shared failure file can contain identical lessons for several projects. The model sees their text, not their scope. Hermes should separate them before asking for edits.

Tier: full (T2), proposal only. Not breaking. See the [reproduction](https://github.com/chandra447/pi-hermes-memory/pull/390#issuecomment-8267036009) and [proposal review](https://github.com/chandra447/pi-hermes-memory/pull/390#issuecomment-8273309125).

## What Changes

- Ask for removals and additions in direct consolidation without weakening replacement safeguards.
- Consolidate global failures and each project's failures independently. Preserve the newest source date per merge and avoid adding a second category tag. Accept a strict shrink even if the shared file is still over its cap.
- Split one timeout across scopes, largest first, with at least 10 seconds per attempted scope. Report unchanged scopes separately from failures and scopes that never started.
- Keep model retries in the same scope, including when a source cannot be found. Never fall back to a whole-file child.

## Capabilities

`consolidation` owns requests and results, `memory-store` enforces scope and metadata, and `background-review` defines the exception to ordinary failure attribution. `extension-lifecycle` owns shared prompt definitions in the code map; no lifecycle change is proposed.

## Out of scope

No changes to configuration, credential scanning, tools, storage formats, dependencies, ordinary review, flush, correction capture, forced subprocess runs or policy-only automatic overflow sweeps. No migration of existing entries.
