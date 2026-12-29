## Context

Pi loads `src/index.ts` and calls its default export with the extension API. A host extension can load the same module and call the factory itself. Junie does this today from a fork. The fork adds a second argument, because a host cannot express its needs through the config file alone:

- Its settings differ from the defaults: `legacy-inject`, no periodic review, `reject` on overflow, smaller limits. Writing them into `hermes-memory-config.json` would put the host's choices into a file the user owns.
- It picks the model for the memory's own completions at the time of each completion: a cheap model when the user has access to it, otherwise the session model. `llmModelOverride` is a fixed reference, and when it does not resolve the chain falls back to the session model with no way for the host to decide.
- Its model providers live in the host process. A `pi -p` child is a plain Pi with its own agent directory and without them, so a fallback to a child fails or uses a model the host did not choose.

On `main`, every direct completion resolves models in one place for review, flush, correction save, and manual consolidation, and in one place for sweep proposals. Each job already has one budget: `reviewCompletionTimeoutMs` for a review completion, the compact and shutdown flush budgets, 30,000 ms for a correction save, and `consolidationTimeoutMs` for consolidation. Consolidation already has an in-process route for hosts that cannot start a child process (#211). Child timeouts and cancellation belong to the watchdog.

## Goals / Non-Goals

Goals:

- A small, stable host API: two optional fields.
- Host `config` behaves exactly like the file, with the same validation and warnings, and wins over it.
- The host chooses the model of every direct completion, and a missing choice never becomes the session model silently.
- A host can keep every completion in process.
- No change for a plain `pi install`.

Non-goals:

- An asynchronous model selector, a new timeout, or any change to existing budgets.
- Passing the host model to `pi -p` children.
- Direct consolidation on overflow when `subprocessFallback` stays `true`.

## Decisions

### Public API

```ts
import type { Api, Model } from "@earendil-works/pi-ai";

/** Returns the model for one memory completion, or `undefined` to skip it. Must not block. */
export type HermesMemoryModelSelector = () => Model<Api> | undefined;

export interface HermesMemoryOptions {
  /** Applied over hermes-memory-config.json with the same validation. */
  config?: Partial<MemoryConfig>;
  model?: HermesMemoryModelSelector;
}

export default function (pi: ExtensionAPI, options?: HermesMemoryOptions): void;
```

- Stable: the two field names, the selector's signature and its `undefined` meaning, and the rule that `config` accepts the config file's keys with the file's semantics. Those keys are already public API, so `config` adds no new contract per key.
- `HermesMemoryOptions` and `HermesMemoryModelSelector` are exported from `src/index.ts`, the package's `main`, together with a type re-export of `MemoryConfig` from `src/types.ts`, which already describes the file's keys.
- There is no top-level `subprocessFallback`. It is a config key, so the file and host `config` set it the same way, and there is no second precedence rule.
- The selector takes no arguments. A host that needs the session reads it from its own `session_start` handler, as Junie does. Adding an argument later does not break existing selectors.
- The selector is synchronous. Widening the return type to a Promise later is backward compatible for hosts, because existing selectors stay valid. That change would need its own place in each job's deadline, so it is out of scope here.

### Configuration precedence and validation

- The loader is split into one function that copies the recognized, valid fields of a raw object over a base config, and two callers: the file (`raw` = parsed JSON, base = defaults) and the host (`raw` = host `config`, base = the file result). Both go through the same type guards, path normalization (`~` expansion, the projects directory check), list sanitizing, clamping, and `console.warn` texts.
- Each source warns once for each invalid value it provides. A value that is invalid in both the file and host `config` warns twice, once per source, naming that source's value.
- Within one source, fallback model lists from `llmModelOverride`'s array form and the list keys are collected together, as today. The collected list replaces the base list. For the file the base has no list, so file behavior is unchanged.
- The legacy `autoConsolidate` alias and `memoryOverflowStrategy` keep their current resolution within each source.
- Options are read once in the factory. The host object is copied, so later changes to it have no effect.
- Config stays synchronous plain TypeScript, as `AGENTS.md` requires.

### Model selection and the Effect deadline model

- The two model-resolution points, for direct completions and for sweep proposals, check for a host selector first. With a selector, the resolved chain is `[selector()]`, and `llmModelOverride` and `llmFallbackModels` are not consulted on the direct transport.
- The selector is called inside the existing completion program, after the abort check and before the per-model `Effect.timeoutOption`. It is synchronous, so it adds no wait, needs no timer of its own, and cannot outlive the job. There is no 10 s limit any more: the limit in #332 existed only because that selector could be asynchronous.
- `undefined` or a throw returns `no_model` before any request. A throw keeps its message in `error`. The session model is never used in their place. A host that wants the session model returns `ctx.model` itself.
- On shutdown, completions are cancelled as they are today. The session signal aborts, and a cancelled completion returns `aborted` without calling the selector. Nothing new is acquired, so nothing new is released.
- The thinking default treats a host model like a configured model override: `off` unless `llmThinkingOverride` is set.
- The selector is called once per direct completion, not cached, so a host can react to sign-in and sign-out between completions.

### `subprocessFallback`

- The key gates only the fallback from a failed direct completion to a child. It does not affect `reviewTransport: "subprocess"`, where the child is the chosen transport, and it changes nothing about how a child runs: arguments, timeouts, the watchdog, and the cancel file stay as they are.
- Review: after a failed or thrown direct completion, the handler logs one `console.warn` naming the job, the direct failure reason, and `subprocessFallback`, and returns. `empty`, `aborted`, and a cancelled session return silently, as they do today before the fallback.
- Flush: the handler skips the child and reuses the existing compact failure notification with the direct failure and `subprocessFallback` as its reason. Shutdown flushes and cancelled compact flushes stay silent, as the existing notification requirement says.
- Correction save: the same warning as review. An aborted completion, or a throw after the session signal aborted, stays silent. The failure memory is recorded as before.
- Consolidation: the existing check for "this host can start a child" becomes "can start a child, and `subprocessFallback` allows it, or the transport is `subprocess`". The in-process route from #211 then applies unchanged: one completion under the consolidation lock within `consolidationTimeoutMs`, the latest session context for automatic consolidation, and no child. Its no-session error gets a variant that names `subprocessFallback` instead of saying the host cannot run a child.
- Sweep proposals: without a session context, the request returns a retryable `provider` failure instead of starting an isolated child.
- Effect rules: no new `setTimeout`, `Date.now()`, or `Promise.race`. Every skip is a plain early return inside the existing programs. Budgets are the ones the jobs already compute once from `Clock`. Child timeouts stay with the watchdog.

### Resources and lifecycle

No new resources, timers, fibers, or child processes. With `subprocessFallback: false`, fewer children start, so shutdown has less to cancel. The consolidation lock on the in-process route is acquired and released by the existing scoped helper, on success, error, interruption, and shutdown alike.

## Risks / Trade-offs

- A host that sets `model` and keeps `subprocessFallback: true` gets fallback children on the session model and the configured overrides, not on the host model. The configuration page says to pair `model` with `subprocessFallback: false` unless the child can resolve the same model through `llmModelOverride` and `childExtensionPaths`.
- A selector that blocks stalls the event loop. The type's documentation says it must return quickly and do no I/O. Junie's selector filters the model registry in memory.
- `Partial<MemoryConfig>` exposes the config type to hosts. Adding a key is not breaking. Renaming or removing one already is breaking, because the same key is public in the file.
- Splitting the loader touches every file-key branch. Existing config tests are the contract and stay unchanged. New tests cover host overrides.

## Migration Plan

None for users. For Junie: once this ships, its memory extension depends on the npm release instead of the fork, drops the top-level `subprocessFallback` option, and passes `subprocessFallback: false` in `config`.

## Verification

- New tests per scenario in the files listed in `proposal.md`, written before the code. Existing assertions stay unchanged.
- `npm run check`, `npm run check:min-sdk` (the factory signature uses Pi types), `npm run check:spec`, the affected test files, and `npm test` because `src/config.ts` and `src/types.ts` change.
- `mise run docs-build` for the documentation page.
