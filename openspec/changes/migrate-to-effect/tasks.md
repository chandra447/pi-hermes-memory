Every task is verified by `npm run check`, the listed test files, and the test-integrity check against the fork point of `refactor/effect` (existing test files unmodified; added files allowed):

```sh
BASE=18a863a0b87fd369e95df2eb33fc1a04090282a9
test -z "$(git diff --diff-filter=MDR "$BASE" -- tests/)"
```

Waves 2 and later also run `node scripts/benchmark-pi-loader.mjs . 5`; the median must stay within +15% of the base (293 ms on the reference machine, so at most 337 ms).

## 1. Foundation

- [x] 1.1 Pin `effect@4.2.1`; add `src/effect/boundary.ts` (`runAbortable`) and `src/effect/clock.ts` (`withTimeSeams`). Verify: `npx tsx --test tests/effect/boundary.test.ts`.
- [x] 1.2 Add `scripts/check-effect-conventions.mjs` to `npm run check`. Verify: a scratch file with a barrel import, `runSync`/`runSyncWith`, `Effect.runPromiseWith`, `runtime.runPromise(`, an `effect/ManagedRuntime` import, `globalThis.setTimeout(` and `Date.now()` fails the check.
- [x] 1.3 Effect conventions, golden modules and v3→v4 crib in `AGENTS.md` (blocks 2.1). Verify: every path it names exists; every v4 name in the crib exists in `node_modules/effect/src`.
- [x] 1.4 `scripts/benchmark-pi-loader.mjs` and a `check:production` CI job. Verify: the benchmark prints a median for `main` and the branch.

## 2. Exemplar

- [x] 2.1 Mutation lock wait on Effect (`markdown-mutation-lock.ts`). Verify: `tests/store/markdown-mutation-lock.test.ts`, `tests/store/memory-store.test.ts`, `tests/store/atomic-lock-coordinator.test.ts`.

## 3. Orchestration slices

- [x] 3.1 Child process and model chain. Verify: `tests/handlers/pi-child-process.test.ts`, `tests/handlers/review-memory-ops.test.ts`, `tests/handlers/thinking-max.test.ts`.
- [x] 3.2 Background review and correction detection. Verify: `tests/handlers/background-review.test.ts`, `tests/handlers/correction-detector.test.ts`, `tests/handlers/lazy-memory-hooks.test.ts`.
- [x] 3.3 Session flush. Verify: `tests/handlers/session-flush.test.ts`.
- [x] 3.4 Consolidation. Verify: `tests/handlers/auto-consolidate.test.ts`.
- [x] 3.5 Background indexing. Verify: `tests/handlers/session-backfill.test.ts`, `tests/handlers/session-live-index.test.ts`.
- [x] 3.6 Memory initialization. Verify: `tests/memory-initialization.test.ts`, `tests/lazy-startup.test.ts`.

## 4. Runtime

- [x] 4.1 Track sweeps and lock sessions in `src/index.ts`. Run `tests/effect/reload.test.ts`, `tests/effect/sweep.test.ts`, `tests/store/atomic-lock-session-lifetime.test.ts` and the lazy startup suite. Check overlapping sessions and retry after interruption.
- [x] 4.2 Resolve internal imports by their shipped `.ts` names. Verify with the loader benchmark, minimum SDK and production install.

## 5. Release gates

- [x] 5.1 Full suite: `npm test`.
- [x] 5.2 `npm run check:min-sdk` and `npm run check:production`.
- [x] 5.3 Startup under Pi's jiti loader within +15% of the baseline (median of 5 fresh processes).
- [x] 5.4 `openspec validate --all --strict`.

## Follow-up (separate change)

- Move tests that import Promise facades used only by tests onto the Effect APIs, then delete those facades.
