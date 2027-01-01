Start after proposal approval. Give each scenario a named test. Use isolated temporary stores, synthetic completions and no external network calls. Keep existing assertions intact.

## 1. Direct instructions

- [ ] 1.1 Reproduce the conflicting consolidation prompt before changing it. Protect review, flush and correction instructions. Verify the new regression fails: `npm test -- tests/constants.test.ts`.
- [ ] 1.2 Request removals and additions for compression, with standalone pruning last. Update the command guide. Verify: `npm test -- tests/constants.test.ts` and `mise run docs-build`.

## 2. Scope and metadata

- [ ] 2.1 Reproduce wrong attribution, lost dates and repeated tags. Check the newest date per merge against the legacy prompt age window. Cover pruning, unpaired additions, identical copies, stale sources and a late scope violation. Verify the regressions fail: `npm test -- tests/handlers/review-memory-ops.test.ts tests/store/memory-store.test.ts`.
- [ ] 2.2 Enforce scoped matching and metadata under the existing lock. Compare Markdown and SQLite search after reload and rollback. Allow strict shrink above the cap only for scoped failure consolidation. Cover ordinary cap rejection, duplicates, unsafe content and non-shrinking drafts. Verify: `npm test -- tests/store/memory-store.test.ts tests/store/sqlite-memory-store.test.ts tests/handlers/review-memory-ops.test.ts`.

## 3. Requests and results

- [ ] 3.1 Capture per-scope requests and recall signals with and without an active project. Check identical missing and out-of-scope errors, atomic rollback, a successful same-scope model retry and no whole-file child. Cover #332's one-pass-per-scope exception. Verify: `npm test -- tests/handlers/auto-consolidate.test.ts tests/handlers/review-memory-ops.test.ts tests/consolidation-without-child.test.ts`.
- [ ] 3.2 Use a controlled clock to check largest-first allocation, unused time, the 10-second boundary, retries, stalled authentication, lock waits and cancellation. Distinguish unchanged, silent, failed and unattempted scopes on disk and in the summary. Verify: `npm test -- tests/handlers/auto-consolidate.test.ts tests/handlers/review-memory-ops.test.ts`.
- [ ] 3.3 Apply the shared budget and per-scope limits. Treat valid no-ops as unchanged. Preserve other targets' fallback and existing sweep behavior. Verify: `npm test -- tests/handlers/auto-consolidate.test.ts tests/consolidation-without-child.test.ts tests/effect/*.test.ts` and `npm run check`.
- [ ] 3.4 Document the shared budget, unchanged and partial results in the command guide and add the Unreleased fix. Verify: `mise run docs-build`, `npm run check:spec` and `git diff --check`.
- [ ] 3.5 Before submitting code, run `npm run check`, `npm run check:min-sdk`, `npm run check:spec`, `npm test` and `npm run check:production -- --upgrade`. Confirm Linux and Windows CI on the submitted revision.
