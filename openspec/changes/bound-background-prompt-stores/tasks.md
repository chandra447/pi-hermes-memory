# Tasks

- [x] Add failing tests proving oversized memory, user, and project stores are bounded to 5,000 chars per section (newest-first, whole entries, omitting oversized entries) in `tests/handlers/background-review.test.ts`, `tests/handlers/session-flush.test.ts`, and `tests/handlers/correction-detector.test.ts`.
  - Verify: `npm test -- tests/handlers/background-review.test.ts tests/handlers/session-flush.test.ts tests/handlers/correction-detector.test.ts` (fails before fix with `13511` chars > `5000`).
- [x] Add `PROMPT_STORE_MAX_CHARS`, `formatStoreExcerpt`, and `formatStoreExcerptText` in `src/prompt-context.ts`.
  - Verify: `npm run check`.
- [x] Wire the shared helper into `src/handlers/background-review.ts`, `src/handlers/session-flush.ts`, and `src/handlers/correction-detector.ts`.
  - Verify: `npm run check && npm test -- tests/handlers/background-review.test.ts tests/handlers/session-flush.test.ts tests/handlers/correction-detector.test.ts`.
- [x] Add failing tests for the omission note, store order and all-oversized stores in `tests/prompt-context.test.ts`, then implement them in `src/prompt-context.ts`.
  - Verify: `npm test -- tests/prompt-context.test.ts`.
- [x] Document the T2 full OpenSpec change (`proposal.md`, `design.md`, `tasks.md`, and delta specs for `background-review`, `session-flush`, and `correction-detection`).
  - Verify: `npm run check:spec`.
