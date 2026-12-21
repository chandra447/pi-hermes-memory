## 1. Failing tests first

- [x] 1.1 Add config tests for default 120000, valid integer bounds, clamping with one warning, and non-integer/non-finite/non-numeric fallback with one warning. Verify: `npm test -- tests/config.test.ts` fails before code changes.
- [x] 1.2 Add background review tests for the default direct timeout, configured timeout on both transports, and subprocess outer timeout with watchdog grace. Verify: `npm test -- tests/handlers/background-review.test.ts` fails before code changes.

## 2. Implementation

- [x] 2.1 Add the default/bounds constants in `src/constants.ts`, the optional key in `src/types.ts`, and validation with one startup warning in `src/config.ts`. Verify: `npm test -- tests/config.test.ts`.
- [x] 2.2 Replace the fixed review timeout with `resolveReviewCompletionTimeoutMs` in `src/handlers/review-memory-ops.ts` and use it for the direct and subprocess paths in `src/handlers/background-review.ts`. Verify: `npm test -- tests/handlers/background-review.test.ts tests/handlers/review-memory-ops.test.ts`.

## 3. Documentation and change artifacts

- [x] 3.1 Document `reviewCompletionTimeoutMs` and its validation on `website/content/configuration.mdx`, add the `[Unreleased]` entry to `CHANGELOG.md`, and complete tasks. Verify: `mise run docs-build` and `npm run check:spec`.

## 4. Final checks

- [x] 4.1 Run `npm run check`, `npm run check:spec`, `npm test -- tests/config.test.ts tests/handlers/background-review.test.ts tests/handlers/review-memory-ops.test.ts`, and `mise run docs-build`. Verify: all commands pass.
