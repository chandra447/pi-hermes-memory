# Design: Bound background prompt store excerpts

## Approach

Add a shared prompt-excerpt helper in `src/prompt-context.ts` and call it from the three background prompt builders (`background-review`, `session-flush`, and `correction-detection`).

- Constant budget: `PROMPT_STORE_MAX_CHARS = 5_000` per store section (`Current Memory`, `Current User Profile`, and `Current Project Memory`). This matches `DEFAULT_MEMORY_CHAR_LIMIT`, `DEFAULT_USER_CHAR_LIMIT`, and `DEFAULT_PROJECT_CHAR_LIMIT` while capping unbounded `policy-only` stores at 15,000 characters total across the three sections (plus the existing 2,000-character failure-memory budget in `background-review`).
- In-budget fast path: when the non-empty entries joined with `ENTRY_DELIMITER` (`\n§\n`) fit within `maxChars`, return the joined string unchanged so existing prompts and entry ordering are preserved byte-for-byte.
- Over-budget selection: iterate from the end of the store, keeping whole entries that fit within the remaining budget (accounting for `ENTRY_DELIMITER`) and skipping entries that do not. Adds append, so the end of the store holds the latest additions; an entry replaced in place keeps its position. Selected entries are emitted in store order.
- Omission note: an over-budget section starts with `[Partial list: N saved entries are not shown here.]`, counted inside the budget. Without it the model treats a partial list as complete and re-adds existing facts, and a store whose entries are all oversized would render as `(empty)`.
- `formatStoreExcerptText`: accepts an already-joined string (used by exported `buildSubprocessReviewPrompt` and `buildDirectReviewUserPrompt` helpers) and delegates to `formatStoreExcerpt(text.split(ENTRY_DELIMITER), maxChars)` when over budget.

## Files and responsibilities

- `src/prompt-context.ts`: defines `PROMPT_STORE_MAX_CHARS`, `formatStoreExcerpt`, and `formatStoreExcerptText`.
- `src/handlers/background-review.ts`: applies `formatStoreExcerpt` in `setupBackgroundReview` and `formatStoreExcerptText` in `buildSubprocessReviewPrompt` and `buildDirectReviewUserPrompt`.
- `src/handlers/session-flush.ts`: applies `formatStoreExcerpt` in `buildDirectFlushUserPrompt`.
- `src/handlers/correction-detector.ts`: applies `formatStoreExcerpt` when building `currentMemory`, `currentUser`, and `currentProject`.

## Resources and error handling

Pure synchronous string formatting. No resources are acquired, no timers or child processes are introduced, and no disk or network I/O is performed.

## Compatibility

- No public API, tool schema, command, config key, or storage format changes.
- Existing stores under 5,000 characters render identically to before.
