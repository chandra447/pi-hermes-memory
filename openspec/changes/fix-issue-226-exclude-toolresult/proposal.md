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

- Adding a deletion tombstone window for recently deleted entries echoed in user or assistant prose.
- Removing the stored-memory sections from the review prompt, which is the other way deleted text can return. #226 stays open for this and for the tombstone.
- Keeping tool errors in the review input. Lessons from failures now come from what the user and the agent wrote about them.
- Changing `getMessageText` behavior for non-collector callers.
- Changing session indexing or tool result rendering.
