## Why

Replacing or removing a global Markdown memory can silently update or delete project-scoped SQLite mirror rows that share matching text, so search results diverge from Markdown and project memories appear missing until the next reconciliation.

Tier: mini. Capability: `memory-store`. Not breaking.

## What Changes

- Scope SQLite mirror replacement, substring removal, and exact removal to the requested target and project, where a null project matches global rows only.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. The behavior is added as a new `memory-store` requirement under `ADDED Requirements`.

## Impact

- **Code**: `src/store/sqlite-memory-store.ts`.
- **Tests**: `tests/store/sqlite-memory-store.test.ts` gains a regression test with global and project-scoped rows.

## Out of scope

- Changing Markdown mutation, replacement, or eviction semantics.
- Changing SQLite schema or search ranking.
