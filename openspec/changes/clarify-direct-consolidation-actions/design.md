## One target, separate requests

Keep `failure` as one target for progress, capacity and timeout. When consolidation runs in direct mode, group the raw entries in `failures.md` by their stored project before stripping metadata. Global is its own group, not a wildcard. Include inactive projects even when no project is bound. The ordinary review view would mix global and active-project entries and omit the others.

Process one non-empty group at a time. Global first, then projects in file order, is a simple choice; correctness does not depend on order. Pass only that group's entries and recall signals to the model. Bind the scope outside its response. Keep existing content checks and prompt fencing.

## One atomic edit per scope

Use the existing mutation path. Hold no Markdown write lock during inference. Under the lock, refresh the file and match only presented sources in the bound scope, checking uniqueness there. Identical copies elsewhere do not count. A missing, changed or out-of-scope source rejects the draft without searching other scopes or quoting entry text. Recheck on write conflicts.

Ask for each merge as consecutive removals followed by one addition. Put standalone pruning last so it cannot supply a date to an unrelated merge. Each addition inherits the matched scope and earliest creation date of its own group; clear the group after the addition. Keep an existing category prefix or use normal failure formatting, including any failure reason. Never infer ownership from the session or the model.

Keep scanning, duplicate checks within scope, delimiter checks, whole-entry protection and strict shrink. Capacity still applies to the shared file: if an enforced cap is already exceeded, a smaller draft that remains over the cap still fails. Use normal publication and search reconciliation. A failed scope cannot undo an earlier commit.

## One time budget

Start one deadline from `consolidationTimeoutMs` for the whole failure target. Discovery, authentication, retries, model calls and lock waits all consume it. A simple way to give later scopes a chance is to divide remaining time among pending scopes, recalculating after each result. For example, with 90 seconds for three scopes, the first could use up to 30. If it takes 10, the other two have 80 left together. This split is illustrative, not a new setting.

Use the existing clock and cancellation paths. Bound authentication, retries and lock waits by the same scope deadline, never a fresh timeout per attempt. Check again under the write lock before publishing. Discard late responses. If publication has started, finish verification and count the actual result. Release locks, leases and signal listeners on success, error, cancellation or shutdown.

A scope may time out while the target still has time for others. At target expiry or cancellation, start no more work. Other targets keep their own budgets.

## Fallback and reporting

A missing, changed or out-of-scope source ends that scope immediately. Otherwise eligible model retries stay within the same scope and time budget. No scoped attempt falls back to the whole-file subprocess: it cannot enforce the boundary. Keep other targets' fallback and existing automatic-sweep deferral unchanged.

Count only verified shrinks. Keep the existing empty-target skip. If every scope commits, report success. If none commits, report failure. Otherwise use the existing partial result with a short reason for each failed or unattempted scope. Distinguish global from a project named “global” and omit entry text. For example:

```text
failure: ✅ consolidated ⚠️ partial: 2/4 saved; project:api failed (scope mismatch); project:web not attempted (deadline)
```
