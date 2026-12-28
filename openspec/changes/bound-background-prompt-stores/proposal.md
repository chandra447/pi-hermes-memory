# Bound background prompt store excerpts

## Why

Under `policy-only` mode, the Markdown memory, user, and project stores can grow without bound, causing background review, pre-compaction flush, and correction save prompts to embed hundreds of thousands of characters on every call. Bounding each embedded store excerpt to a fixed whole-entry budget keeps background prompt cost predictable while preserving recent context.

## What Changes

- Tier: **full** (touches three capabilities: `background-review`, `session-flush`, `correction-detection`; no new config keys, tools, or storage changes, and not BREAKING).
- Capabilities touched: `background-review`, `session-flush`, `correction-detection`.
- Cap each of the `Current Memory`, `Current User Profile`, and `Current Project Memory` sections in background review, direct session flush, and correction prompts at 5,000 characters.
- Leave stores that fit within 5,000 characters unchanged in their existing order.
- When a store exceeds 5,000 characters, include the whole entries nearest the end of the store that fit, in store order, and omit the rest without mid-entry truncation.
- State in the section how many entries were omitted, so a partial or fully omitted store is never presented as complete or empty.

## Out of scope

- Adding a configurable prompt token or character budget key (would require a T2 change).
- Reordering the prompt layout for provider prefix caching.
- Bounding the conversation section, and reporting prompt sizes to the user.
- Changing how `memory.md`, `user.md`, or project stores are capped or consolidated on disk.
- Modifying failure-memory budgeting (already capped at 2,000 characters in `background-review`).
