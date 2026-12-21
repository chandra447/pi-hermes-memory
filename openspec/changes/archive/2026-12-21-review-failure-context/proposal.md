## Why

Background review can add duplicate or paraphrased failure memories because its prompts never show the failure store; showing the relevant existing entries lets the reviewer update or avoid repeating them.

Tier: mini. Capabilities: `background-review` (behavior), with internal helpers in `memory-store` and `prompt-injection`. Not breaking.

## What Changes

- Both background review transports include a bounded list of existing failure memories covering global entries and the active project.
- Entries are read from disk before each review without changing cached store state or the frozen snapshot, falling back to cached entries on read failure; they are content-scanned, context-fenced, and limited to 2,000 characters of whole entries, most recent first.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. The behavior is added as a new `background-review` requirement under `ADDED Requirements`.

## Impact

- **Code**: `src/handlers/background-review.ts`, `src/store/memory-store.ts`, `src/prompt-context.ts`.
- **Tests**: `tests/handlers/background-review.test.ts`, `tests/prompt-injection.test.ts`, `tests/store/memory-store.test.ts`, `tests/handlers/lazy-memory-hooks.test.ts`.

## Out of scope

- Similarity scoring or automatic failure deduplication.
- Changing failure injection limits for the main system prompt.
- Changing review prompt sections for memory, user profile, or project memory.
