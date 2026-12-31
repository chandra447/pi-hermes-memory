## Why

Users with slow local or remote providers can configure how long one background-review completion may take instead of hitting a fixed 120,000 ms ceiling, while invalid values clamp or fall back with a clear startup warning.

Tier: full. Capabilities: `configuration`, `background-review`. Not breaking: the default remains 120,000 ms and behavior is unchanged when the key is unset.

## What Changes

- Add the optional config key `reviewCompletionTimeoutMs` (default 120000 ms), accepting only integers from 1000 to 600000 ms.
- Clamp out-of-range integers to the nearest bound (1000 or 600000) with one startup warning; non-integer, non-finite, or non-numeric values fall back to 120000 with one startup warning.
- Apply the resolved timeout to one background-review completion on both the direct in-process transport and the `pi -p` subprocess fallback. The timeout still bounds one completion per transport, not the whole review, and the subprocess watchdog keeps its 5,000 ms exit grace.
- Document the key and its warning behavior on the configuration page and add an `[Unreleased]` changelog entry.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `configuration`: new `reviewCompletionTimeoutMs` validation, bounds, and startup-warning behavior (ADDED requirement).
- `background-review`: the subprocess timeout requirement now references the configured value, and a new requirement covers the timeout on both transports. The maintainer approved this proposal and the MODIFIED requirement.

## Impact

- **Code**: `src/constants.ts`, `src/types.ts`, `src/config.ts`, `src/handlers/review-memory-ops.ts`, `src/handlers/background-review.ts`.
- **Tests**: `tests/config.test.ts` and `tests/handlers/background-review.test.ts`; existing assertions stay unchanged.
- **Docs**: `website/content/configuration.mdx` and `CHANGELOG.md` `[Unreleased]`.
- **API**: additive optional config key; no tool, command, message, or storage format changes.
- **Runtime**: no new dependency; config stays synchronous TypeScript and the child-process watchdog still owns child timeouts.

## Out of scope

- Changing the 120000 ms default or making the review timeout unbounded.
- Changing consolidation, flush, or correction timeouts, or the one-completion-per-transport semantics from #197.
- Moving child timeout enforcement out of the watchdog.
