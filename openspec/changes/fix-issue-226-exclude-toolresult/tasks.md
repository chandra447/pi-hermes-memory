# Tasks

- [x] Add failing tests for tool output in the collector, review, flush and correction prompts.
  - Verify: `npm test -- tests/handlers/message-parts.test.ts tests/handlers/background-review.test.ts tests/handlers/session-flush.test.ts tests/handlers/correction-detector.test.ts`.
- [x] Skip `toolResult` messages in `src/handlers/message-parts.ts`.
  - Verify: the command above and `npm run check`.
- [x] Describe the behavior in `website/content/learning.mdx` and `CHANGELOG.md`, and add deltas for all three capabilities.
  - Verify: `npm run check:spec`.
