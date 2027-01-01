## One target, separate requests

Group raw `failures.md` entries by stored project before stripping metadata. Global is its own scope, not a wildcard. Include inactive projects. Send only the selected scope's entries and recall signals, with existing content checks and prompt fencing. Bind the scope outside the model response.

With `subprocessFallback: false`, one direct failure pass per scope takes precedence over the single completion in `add-host-embedding-options` (#332). Keep the existing consolidation lock and session rules. No scoped request falls back to a whole-file child, even on provider error.

## One atomic edit per scope

Hold no Markdown write lock during inference. Under the existing lock, refresh the file and match only unchanged, presented sources in the bound scope. Check uniqueness there and revalidate on write conflicts. Missing sources and matches only in another scope both mean “source not found in this scope”. Reject the whole draft without searching other scopes or quoting entry text. The next configured model may retry within the same scope and time allowance.

Ask for consecutive removals followed by one addition per merge, then standalone pruning. Keep a single source's creation date or the newest date in each merge group. Legacy prompt injection filters by creation date (seven days by default). Using an older date could hide a recent lesson at the next session. Keep an existing category prefix or use normal failure formatting, including any failure reason.

For scoped failure consolidation only, compare the encoded size of the shared file before and after each plan under the lock. A strict decrease is enough for the size check even if the file remains over its cap. Otherwise no scope could make progress when several independent merges are needed. Keep all other write safeguards, publication and search reconciliation unchanged.

## One time budget

Start one deadline from `consolidationTimeoutMs` for the failure target. Process non-empty scopes by descending encoded size. Before each pass, divide remaining time by the number of pending scopes, including the current one. Round down to whole milliseconds and give the pass at least 10 seconds. If less than 10 seconds remain, stop and mark the rest not attempted.

For example, with 25 seconds for three scopes, the largest gets 10 seconds. If it uses all 10, the next gets 10 and the last cannot start if only 5 remain. If the first finishes in 3 seconds, the other two can each get 11.

Discovery and any lease wait consume the target budget. Authentication, model retries and write-lock waits share the current pass's deadline. Use the existing clock and cancellation paths. Check again under the write lock before publishing. Discard late responses. If publication has begun, verify the outcome before reporting it. Release locks, leases and signal listeners on success, error, cancellation or shutdown.

## Reporting

A valid empty operation list needs no write or retry. It is not a silent or malformed completion. If all scopes are unchanged, report that nothing needed to change, not that space was freed. Keep the existing empty-target skip.

Continue after a scope failure while time permits. With no failed or skipped scopes, saved and unchanged outcomes are both normal. Otherwise report partial progress if any scope committed, or failure if none did. Name failed and unattempted scopes with short reasons, never entry text. For example:

```text
failure: ⚠️ partial: 1 saved, 1 unchanged; project:api failed (source not found in this scope); project:web not attempted (time budget)
```
