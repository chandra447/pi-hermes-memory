Every task is checked with `npm run check` plus the command it names. Existing test assertions stay unchanged. Each group starts with a test that fails before its code.

## 1. Host configuration

- [ ] 1.1 Add tests for the `Host configuration overrides`, `Host fallback model list replaces the file list`, and `Subprocess fallback setting` scenarios. Verify: `npm test -- tests/config.test.ts` fails on the new tests.
- [ ] 1.2 Split the config loader into one field-copying function shared by the file and host `config`, add `subprocessFallback` to `MemoryConfig`, and collect fallback model lists per source. Verify: `npm test -- tests/config.test.ts`.
- [ ] 1.3 Document `subprocessFallback` and host `config` precedence on `website/content/configuration.mdx`, and add the `[Unreleased]` entry to `CHANGELOG.md`. Verify: `mise run docs-build`.

## 2. Factory options

- [ ] 2.1 Add tests for the `Factory options for embedding hosts` scenarios: plain Pi call, empty options, options read once. Verify: `npm test -- tests/index.test.ts` fails on the new tests.
- [ ] 2.2 Accept `HermesMemoryOptions` in the default export, apply host `config` once, and export `HermesMemoryOptions`, `HermesMemoryModelSelector`, and the `MemoryConfig` type. Verify: `npm test -- tests/index.test.ts` and `npm run check:min-sdk`.
- [ ] 2.3 Add an "Embedding in another extension" section to `website/content/configuration.mdx` with the option shape, precedence, and the advice to pair `model` with `subprocessFallback: false`, and extend the `[Unreleased]` entry. Verify: `mise run docs-build`.

## 3. Host model selection

- [ ] 3.1 Add tests for the `Host model selection for direct completions` scenarios on direct completions and on sweep proposals. Verify: `npm test -- tests/handlers/review-memory-ops.test.ts tests/handlers/consolidation-proposal.test.ts` fails on the new tests.
- [ ] 3.2 Pass the selector through the config handed to the jobs, use it at both model-resolution points after the abort check, return `no_model` for `undefined` or a throw, and apply the `off` thinking default. Verify: `npm test -- tests/handlers/review-memory-ops.test.ts tests/handlers/consolidation-proposal.test.ts`.

## 4. No subprocess fallback for review, flush, and correction save

- [ ] 4.1 Add tests for the `Review without subprocess fallback` scenarios. Verify: `npm test -- tests/handlers/background-review.test.ts` fails on the new tests.
- [ ] 4.2 Skip the review child with one warning when `subprocessFallback` is `false`. Verify: `npm test -- tests/handlers/background-review.test.ts`.
- [ ] 4.3 Add tests for the `Flush without subprocess fallback` scenarios. Verify: `npm test -- tests/handlers/session-flush.test.ts` fails on the new tests.
- [ ] 4.4 Skip the flush child and reuse the compact failure notification when `subprocessFallback` is `false`. Verify: `npm test -- tests/handlers/session-flush.test.ts`.
- [ ] 4.5 Add tests for the `Correction save without subprocess fallback` scenarios. Verify: `npm test -- tests/handlers/correction-detector.test.ts` fails on the new tests.
- [ ] 4.6 Skip the correction child with one warning when `subprocessFallback` is `false`, silent when aborted. Verify: `npm test -- tests/handlers/correction-detector.test.ts`.

## 5. No subprocess fallback for consolidation

- [ ] 5.1 Add tests for the `Consolidation without subprocess fallback` scenarios, including automatic consolidation with and without a session. Verify: `npm test -- tests/handlers/auto-consolidate.test.ts` fails on the new tests.
- [ ] 5.2 Route consolidation through the in-process route when `subprocessFallback` is `false` and the transport is `direct`, pass the latest session context to automatic consolidation in that case, and add the no-session error that names `subprocessFallback`. Verify: `npm test -- tests/handlers/auto-consolidate.test.ts tests/consolidation-without-child.test.ts`.
- [ ] 5.3 Add tests for the `Sweep proposals without subprocess fallback` scenario. Verify: `npm test -- tests/handlers/consolidation-proposal.test.ts` fails on the new test.
- [ ] 5.4 Return a retryable failure instead of an isolated child for a sweep proposal without a session context when `subprocessFallback` is `false`. Verify: `npm test -- tests/handlers/consolidation-proposal.test.ts`.

## 6. Final checks

- [ ] 6.1 Run `npm run check`, `npm run check:min-sdk`, `npm run check:spec`, `npm test`, and `mise run docs-build`. Verify: all pass.
