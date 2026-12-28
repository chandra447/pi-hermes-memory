## Why

An agent correcting one fact must currently resend the whole entry or remove and recreate it, risking lost sibling facts or a reset creation date (#314). This proposal supersedes the implementation plan in #322 and requests approval before porting the code.

## What Changes

- Add `memory_patch(target, old_text, new_text)` for one literal occurrence in one entry. An empty replacement removes just the fragment.
- Validate the resulting entry, not just the input. Refuse ambiguous matches, entry splits, duplicates and enforced capacity overflow.
- Use verified Markdown publication. Retry unrelated conflicts, but stop if the original entry changed rather than risk applying a patch twice.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `memory-store`: additive fragment editing contract for the memory tools.

## Impact

T2 (full), additive; no breaking changes, migration or new dependencies. Affects the interactive memory tool, store, tests and usage documentation. Existing files and callers remain valid.

## Out of scope

No bulk editing, regular expressions, changes to whole-entry operations, search output, prompt snapshots or storage format. Unlike the original PR, this proposal does not expand the maintenance child tool allowlist or change built-in policy text. Those contracts require separate review.
