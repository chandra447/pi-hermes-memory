## Why

An extension that embeds pi-hermes-memory can configure it, choose the model for its background completions, and keep those completions out of `pi -p` children, without writing `hermes-memory-config.json` into the user's agent directory. A plain `pi install` sees no change.

Junie is the first such host. It loads the extension from its own extension and passes settings that differ from the defaults: `legacy-inject` mode, no periodic review, `reject` on overflow. It also picks a cheap model for the memory's own completions and falls back to the session model when the user has no access to it. A `pi -p` child cannot serve that host. The child is a plain Pi with its own agent directory and without the host's model providers, so a fallback to it either fails or runs on a model the host did not choose.

Tier: full. Capabilities: `extension-lifecycle`, `configuration`, `background-review`, `session-flush`, `correction-detection`, `consolidation`. Not breaking: every addition is optional, and without it behavior is unchanged.

## What Changes

- The default export accepts an optional second argument, `HermesMemoryOptions`, with two optional fields: `config` and `model`. Pi calls the factory with `pi` only, so a regular install is unaffected.
- `config` is applied over `hermes-memory-config.json`. Each key goes through the same validation, normalization, and startup warnings as the same key in the file. Invalid or `undefined` values keep the file's value.
- `model` is a synchronous function that every direct completion calls once before its first request. It applies to background review, session flush, correction save, and consolidation, including sweep proposals. The returned model replaces `llmModelOverride` and `llmFallbackModels`. `undefined` or a throw ends that completion with `no_model`, and the session model is not used in its place.
- A new config key, `subprocessFallback` (default `true`). With `false`, a failed direct completion is not retried in a `pi -p` child. Review, flush, and correction save skip with one diagnostic instead. Consolidation takes the in-process route that hosts without child-process support already use. `reviewTransport: "subprocess"` is unaffected.
- No new timeout setting. `model` is synchronous, so it adds no wait to any budget, and the existing budgets bound each job: `reviewCompletionTimeoutMs`, the flush budgets, the correction save's 30,000 ms, and `consolidationTimeoutMs`.
- Documentation: `website/content/configuration.mdx` documents `subprocessFallback` and a new section on embedding. `CHANGELOG.md` `[Unreleased]` gets one entry per addition.

This replaces the code in #332, which predates Effect and OpenSpec. Compared with #332, `model` is synchronous and has no 10 s timer, the top-level `subprocessFallback` option is gone (the config key covers it), and consolidation reuses the in-process route from #211 instead of a new shared deadline. The budget regression reported in that review goes away with that code.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `extension-lifecycle`: factory options, read once at load, and unchanged behavior without them (ADDED).
- `configuration`: precedence and validation of host `config`, and the `subprocessFallback` key (ADDED).
- `background-review`: the host model selection for every direct completion, and review without a subprocess fallback (ADDED).
- `session-flush`: flush without a subprocess fallback (ADDED).
- `correction-detection`: correction save without a subprocess fallback (ADDED).
- `consolidation`: consolidation without a subprocess fallback (ADDED).

The new requirements say they take precedence over the existing fallback and model-chain requirements when `subprocessFallback` is `false` or `model` is supplied. If the maintainer prefers MODIFIED blocks on those requirements instead, the change can switch to them.

## Impact

- **Code**: `src/index.ts`, `src/config.ts`, `src/types.ts`, `src/handlers/review-memory-ops.ts`, `src/handlers/background-review.ts`, `src/handlers/session-flush.ts`, `src/handlers/correction-detector.ts`, `src/handlers/auto-consolidate.ts`, `src/handlers/consolidation-proposal.ts`.
- **Tests**: `tests/config.test.ts`, `tests/index.test.ts`, `tests/handlers/review-memory-ops.test.ts`, `tests/handlers/background-review.test.ts`, `tests/handlers/session-flush.test.ts`, `tests/handlers/correction-detector.test.ts`, `tests/handlers/auto-consolidate.test.ts`, `tests/handlers/consolidation-proposal.test.ts`. Existing assertions stay unchanged.
- **Docs**: `website/content/configuration.mdx`, `CHANGELOG.md` `[Unreleased]`.
- **API**: new public types `HermesMemoryOptions` and `HermesMemoryModelSelector`, exported from the package entry point, and an additive config key. No tool, command, storage format, or existing message changes.
- **Runtime**: no new dependency, timer, or resource. The child-process watchdog still owns every child timeout.

## Out of scope

- An asynchronous `model`. It would need its own place in each job's deadline. It can be added later without breaking hosts, because widening the accepted return type keeps existing selectors valid.
- Passing the host model to a `pi -p` child. A host that sets `model` and keeps `subprocessFallback: true` gets fallback children on the existing model arguments.
- Changing `llmModelOverride`, `llmFallbackModels`, or any timeout default.
- Direct consolidation on overflow for hosts that keep `subprocessFallback: true`. Those keep the subprocess route.
- Reloading options mid-session. They are read once when the factory runs, like the config file.
