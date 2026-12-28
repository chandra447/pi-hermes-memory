## Why

Deleted memory entries echoed in tool output (such as `memory_search` or `memory_remove` results) are currently labeled `[ASSISTANT]` and fed into background review, session flush, and correction detection, allowing auto-capture to re-materialize deleted entries (#226).

Tier: mini. Capabilities: `background-review`. Not breaking. (Uses a `MODIFIED` delta on `background-review/Conversation snapshot for review` because the existing requirement explicitly included tool-result messages; maintainer approval is noted for the delta.)

## What Changes

- Exclude `toolResult` messages from the shared conversation collector used by background review, session flush, and correction detection.
- Excluded `toolResult` messages no longer appear as `[ASSISTANT]: ` text, do not consume slots in `recentMessages` windows, and do not count toward the 4-part short-conversation guard in background review.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `background-review`: update "Conversation snapshot for review" so `toolResult` messages are excluded instead of prefixed with `[ASSISTANT]: `.

## Impact

- **Code**: `src/handlers/message-parts.ts`.
- **Tests**: `tests/handlers/message-parts.test.ts` (new), `tests/handlers/background-review.test.ts`.

## Out of scope

- Blocking a deleted entry that the user or the agent repeats. Saving what they say is what review is for, so this is not planned.
- Removing the stored-memory sections from the review prompt. The model needs them to avoid saving duplicates. Markdown is the source of truth, so an entry deleted only from SQLite is still stored and can return.
- Keeping tool errors in the review input. Lessons from failures now come from what the user and the agent wrote about them.
- Changing `getMessageText` behavior for non-collector callers.
- Changing session indexing or tool result rendering.
