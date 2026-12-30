## Why

On long sessions the flush before compaction can save nothing and report `parse_error`, because the model answers the conversation in prose instead of returning memory operations.

The conversation is the last thing in a direct prompt, and the instruction to return JSON is only in the system prompt, far before it. On three long real sessions with `gpt-6-luna`, the 0.12.0 prompt failed in 5 of 9 requests, and the same prompt with the reminder in 0 of 15. The 0.15.0 prompt, which leaves out raw tool output, also failed in 0 of 15. It is much shorter, but the conversation is still last, so the reminder protects longer sessions.

Tier: mini. Capabilities: `session-flush`, `background-review`, `correction-detection`. Not breaking.

## What Changes

- Direct flush, review, and correction prompts end with a short reminder after the conversation: do not reply to it, return only the JSON object.
- Subprocess prompts do not change, because a child saves through the memory tools and returns no JSON.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. The behavior is added as new requirements under `ADDED Requirements`.

## Impact

- **Code**: `src/constants.ts`, `src/handlers/session-flush.ts`, `src/handlers/background-review.ts`, `src/handlers/correction-detector.ts`.
- **Tests**: the test file of each handler.

## Out of scope

- Consolidation prompts, which carry no conversation.
- A retry after an unparsable answer.
