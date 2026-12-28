## Why

Deleted memory entries echoed in tool output (such as `memory_search` or `memory_remove` results) are currently labeled `[ASSISTANT]` and fed into background review, session flush, and correction detection, allowing auto-capture to re-materialize deleted entries (#226).

Tier: full, because one shared collector changes three capabilities: `background-review`, `session-flush`, `correction-detection`. Not breaking. `background-review/Conversation snapshot for review` explicitly included tool-result messages, so its delta is `MODIFIED`; the maintainer approved it on 2026-12-28.

## What Changes

- Exclude `toolResult` messages from the shared conversation collector used by background review, session flush, and correction detection.
- Excluded `toolResult` messages no longer appear as `[ASSISTANT]: ` text, do not consume slots in `recentMessages` windows, and do not count toward the 4-part short-conversation guard in background review.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `background-review`: update "Conversation snapshot for review" so `toolResult` messages are excluded instead of prefixed with `[ASSISTANT]: `.
- `session-flush`: exclude tool output from the flush conversation.
- `correction-detection`: exclude tool output from the recent conversation.

## Impact

- **Code**: `src/handlers/message-parts.ts`.
- **Tests**: `tests/handlers/message-parts.test.ts` (new), `tests/handlers/background-review.test.ts`, `tests/handlers/session-flush.test.ts`, `tests/handlers/correction-detector.test.ts`.

## Out of scope

- Blocking a deleted entry that the user or the agent repeats. Saving what they say is what review is for, so this is not planned.
- Removing the stored-memory sections from the review prompt. The model needs them to avoid saving duplicates. Markdown is the source of truth, so an entry deleted only from SQLite is still stored and can return.
- Keeping tool errors in the review input. Lessons from failures now come from what the user and the agent wrote about them.
- Changing `getMessageText` behavior for non-collector callers.
- Changing session indexing or tool result rendering.
