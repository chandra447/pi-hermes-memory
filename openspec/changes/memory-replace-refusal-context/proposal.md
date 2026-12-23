## Why

A refused `memory_replace` currently lists only the omitted units, so callers must re-read the store and hand-assemble content; echoing the full original entry and stating the whole-entry rule in the tool description lets a caller fix the call in one retry instead of guessing.

Tier: mini. Capabilities: `memory-store`. Not breaking.

## What Changes

- Whole-entry replacement refusals include the metadata-stripped original entry verbatim, plus a pointer to `memory_remove` + `memory_add` for lossy rewrites.
- The `memory_replace` tool description, its `content` parameter description, and the shared memory tool description state that content must include the entire existing entry verbatim.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. Behavior is added as new `memory-store` requirements under ADDED Requirements.

## Impact

- **Code**: `src/store/memory-store.ts`, `src/tools/memory-tool.ts`, `src/constants.ts`.
- **Tests**: `tests/store/memory-store.test.ts`, `tests/tools/memory-tool.test.ts`.

## Out of scope

- Changing the whole-entry validation semantics or splitting rules.
- Adding patch or append modes to `memory_replace`.
- Changing the `memory_remove` error messages.
