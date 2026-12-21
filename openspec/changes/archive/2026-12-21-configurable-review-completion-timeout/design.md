## Context

Background review has bounded each completion with a hardcoded `REVIEW_COMPLETION_TIMEOUT_MS = 120_000` on both the in-process direct transport and the `pi -p` subprocess fallback. Providers with slow prefill can exceed it, and there is no way to raise the budget. The maintainer chose a bounded config key (unlike the original PR's 600000 ms default and verbatim values) so existing installations keep the same default and out-of-range input cannot break timers.

Storage and config remain synchronous plain TypeScript. Background review runs as Effect fibers; the subprocess child is bounded by the existing watchdog, which owns child timeouts and receives `timeoutMs` from the caller.

## Goals / Non-Goals

- Add `reviewCompletionTimeoutMs`, default 120000 ms, valid integers 1000..600000.
- Out-of-range integers clamp to the nearest bound; non-integer or invalid values fall back to 120000; exactly one startup warning for each invalid input.
- Use the resolved value for one review completion on both transports, preserving one-completion-per-transport semantics (#197) and the watchdog's 5000 ms outer `pi.exec` grace.
- Do not change consolidation, flush, or correction timeouts, tool output, storage formats, or the default behavior when the key is absent.

## Decisions

### Config key and validation

- Add `reviewCompletionTimeoutMs?: number` to `MemoryConfig` and constants `DEFAULT_REVIEW_COMPLETION_TIMEOUT_MS = 120_000`, `REVIEW_COMPLETION_TIMEOUT_MIN_MS = 1_000`, `REVIEW_COMPLETION_TIMEOUT_MAX_MS = 600_000`.
- In `loadConfig`, ignore an absent key. For any present value:
  - If it is not a finite integer number, keep the 120000 default and emit one `console.warn` in the existing `⚠️ <key> ...` style naming the invalid value and default.
  - If it is an integer below 1000 or above 600000, set the nearest bound and emit one warning naming the configured value and the bound.
  - Otherwise use the integer verbatim with no warning.
- Every invalid value produces exactly one warning per load; the warning is evaluated at startup only, matching the existing `consolidationTimeoutMs` and `flushCompactTimeoutMs` behavior.

### Resolving and applying the timeout

- Replace the exported `REVIEW_COMPLETION_TIMEOUT_MS` with `resolveReviewCompletionTimeoutMs(config)` in `review-memory-ops.ts`, falling back to `DEFAULT_REVIEW_COMPLETION_TIMEOUT_MS` when unset, and update the direct completion's default parameter to the same constant.
- Compute the resolved timeout once per review in `background-review.ts` and pass it to both the direct `runDirectMemoryCompletion` call and the subprocess `execChildPrompt` options. The existing `Effect.timeoutOption(timeoutMs)` around the direct attempt and the watchdog argument carry the one budget per completion. No new timer is introduced; the watchdog remains the only child-timeout owner and `pi.exec` keeps its `timeoutMs + 5000` outer cap.

### Resources and lifecycle

- No new resources: the direct timeout uses the existing `Effect.timeoutOption` and the child timeout stays on the existing watchdog process. Abort and shutdown behavior is unchanged.

## Risks / Trade-offs

- Config changes take effect on the next Pi start or `/reload`, same as other keys.
- Non-integer values inside the range fall back to 120000 instead of rounding, avoiding silent precision changes.
- Out-of-range values are clamped rather than rejected, so a typo still yields a working bounded timeout while the warning names the input.

## Verification

- New config tests cover default, valid bounds, clamping with one warning, non-integer, non-finite, and non-numeric values with one warning.
- Background review tests cover the default direct timeout, configured timeout on both transports, and watchdog grace on the outer `pi.exec` timeout; existing assertions remain unchanged.
- `npm run check`, `npm run check:spec`, relevant test files, and the docs site build.
