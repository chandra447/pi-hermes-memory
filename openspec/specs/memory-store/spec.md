# memory-store Specification

## Purpose
Defines the Markdown-backed persistent memory stores (MEMORY.md, USER.md, failures.md), their entry format and mutation semantics, character limits and overflow/policy modes, atomic cross-process persistence with recovery snapshots, and the SQLite mirror, usage tracking, and corruption recovery behind them.

## Requirements

### Requirement: Store files and targets
The store SHALL persist three targets as separate files in its memory directory: `memory` in `MEMORY.md`, `user` in `USER.md`, and `failure` in `failures.md`; project stores SHALL be independent stores rooted at `<agent-root>/<projectsMemoryDir>/<projectName>` and use `projectCharLimit` for their `memory` target.
#### Scenario: Defaults and target isolation
- **WHEN** the global memory directory is not configured
- **THEN** the store uses `<agent-root>/pi-hermes-memory`, where agent root is `PI_CODING_AGENT_DIR` when set or `~/.pi/agent` otherwise
- **AND** adding to `memory` writes only `MEMORY.md`, adding to `user` writes only `USER.md`, and adding a failure writes only `failures.md`
#### Scenario: Missing files load empty
- **WHEN** a store loads from a directory with no `MEMORY.md`, `USER.md`, or `failures.md`
- **THEN** all targets report zero entries, the directory is created recursively if needed, and no error occurs
#### Scenario: Project stores are separate roots
- **WHEN** a project store is created with a project memory directory and `projectCharLimit`
- **THEN** it reads and writes `MEMORY.md` under `<agent-root>/projects-memory/<projectName>` (or configured `projectsMemoryDir`) independent of the global store
- **AND** its `memory` target is capped by `projectCharLimit` (default 5000)

### Requirement: Entry serialization and metadata
Entries SHALL be stored in file order joined by `\n§\n`, trimmed, blank entries ignored, identical raw entries deduplicated preserving first occurrence, and written with an HTML metadata comment carrying `created`, `last`, and optional `project64`; legacy entries without metadata SHALL default dates to today, and content containing `\n§\n` SHALL be rejected before publishing.

#### Scenario: Reading deduplicates identical raw entries
- **WHEN** a file contains duplicate raw `\n§\n`-separated entries among distinct entries
- **THEN** loading returns unique raw entries in first-occurrence order and strips metadata from read APIs
- **AND** the same visible text with different metadata comments is not deduplicated on load because only adding compares decoded text

#### Scenario: New entries carry created and last dates
- **WHEN** an entry is added to any target
- **THEN** the file contains the trimmed entry followed by ` <!-- created=YYYY-MM-DD, last=YYYY-MM-DD -->` using today's UTC date for both fields

#### Scenario: Legacy entries without metadata default to today
- **WHEN** a file contains plain entry text with no metadata comment
- **THEN** it decodes with today's UTC date for `created` and `last` and no project scope

#### Scenario: Embedded delimiter splits content (known limitation)
- **WHEN** a legacy file already contains two fragments separated by `\n§\n`
- **THEN** the reader continues to load both fragments as separate entries in file order

#### Scenario: Delimiter-containing content is rejected
- **WHEN** content containing `\n§\n` is added, replaced, planned, or included in a failure write
- **THEN** the mutation fails before publishing with a delimiter error, disk bytes and entries are unchanged, and one logical entry never persists as two

#### Scenario: Project metadata and Unicode round-trip
- **WHEN** an entry is written with a project scope or with CJK text and emoji
- **THEN** the project scope round-trips through the base64url `project64` metadata field and the text is preserved

### Requirement: Character limits and mode enforcement
Character usage for capacity SHALL be joined encoded entries including metadata, with limits `memoryCharLimit`, `userCharLimit`, and `projectCharLimit` (each default 5000), and `2 × memoryCharLimit` for `failure`; caps SHALL be enforced only in `legacy-inject` mode, never in `policy-only` mode.
#### Scenario: Enforced mode rejects an over-limit add
- **WHEN** `memoryMode` is `legacy-inject` and adding encoded content would exceed `memoryCharLimit`
- **THEN** the add fails with an error mentioning `exceed the limit` and `chars`
#### Scenario: Policy-only bypasses caps for all targets and project stores
- **WHEN** `memoryMode` is `policy-only` with limits of 1 char and entries are added to memory, user, failure, and a project store
- **THEN** every add succeeds and no consolidator is invoked
#### Scenario: Policy-only bypasses caps for replacement and batch plans
- **WHEN** `memoryMode` is `policy-only` and replacement or batch-plan operations produce over-limit content
- **THEN** the operation succeeds
#### Scenario: Result usage counts encoded entries
- **WHEN** a successful mutation returns a usage string
- **THEN** in enforced mode it is `<pct>% — <current>/<limit> chars` with the percentage capped at 100, and in policy-only mode it is `<current> chars`
- **AND** `<current>` counts the joined encoded entries including metadata comments
#### Scenario: Prompt header usage counts rendered entries
- **WHEN** a store has entries with metadata comments and renders its memory, user, or project prompt block
- **THEN** global memory and user headers count the joined metadata-stripped snapshot entries rendered in that block, while the project block renders live raw entries including metadata comments and counts those raw entries
- **AND** header counts can therefore differ from tool result usage for the same store
#### Scenario: Block headers follow the mode
- **WHEN** prompt blocks or a project block are rendered in policy-only versus enforced mode
- **THEN** policy-only headers show `[<n> chars]` with no percentage and enforced headers show `[<pct>% — <current>/<limit> chars]`

### Requirement: Add and duplicate handling
Adding an entry SHALL trim content, reject empty content with `Content cannot be empty.`, append new entries returning `Entry added.`, and treat identical decoded content in the same scope as a successful no-op with `Entry already exists (no duplicate added).`
#### Scenario: Successful add persists one entry
- **WHEN** an entry is added to an empty `memory` target
- **THEN** the result succeeds with `target: "memory"`, `entry_count: 1`, a usage string, message `Entry added.`, and the file contains the entry
#### Scenario: Exact duplicate is a no-op
- **WHEN** identical content is added twice to the same target
- **THEN** the second result succeeds with message `Entry already exists (no duplicate added).` and the file still has one entry
#### Scenario: Failure duplicates compare project scope
- **WHEN** identical decoded failure text is added under a different project scope
- **THEN** it is stored separately rather than treated as a duplicate
#### Scenario: Empty content is rejected
- **WHEN** adding whitespace-only content
- **THEN** the result fails with `Content cannot be empty.`
#### Scenario: Sequential and Unicode adds persist
- **WHEN** two entries are added sequentially or an entry contains CJK text and emoji
- **THEN** both entries remain in the file and `entry_count` reflects them

### Requirement: Failure memory encoding and project scoping
A failure-memory add SHALL encode `[<category>] <content>` plus optional ` — Failed: `, ` — Tool state: `, and ` — Corrected to: ` segments in order, write the `failure` target with message `Failure memory saved: <category>`, and deduplicate identical failure text only within the same project scope.
#### Scenario: Exact failure memory is deduplicated
- **WHEN** the same failure content, category, and failure reason are saved twice without a project
- **THEN** the first succeeds with message `Failure memory saved: <category>` and the second reports `Entry already exists (no duplicate added).`, leaving one entry
#### Scenario: Identical failure text in distinct scopes is kept
- **WHEN** the same failure content is saved for `project-a`, for `project-b`, and with no project
- **THEN** three entries exist, and a repeat for `project-a` is treated as a duplicate
#### Scenario: Failure text includes optional segments in order
- **WHEN** a failure is saved with content, category, failure reason, tool state, and correction
- **THEN** the stored text is `[<category>] <content> — Failed: <reason> — Tool state: <state> — Corrected to: <correction>`
- **AND** the metadata comment records the project scope when supplied
#### Scenario: Failure char budget is twice memory limit
- **WHEN** `memoryCharLimit` is configured and a failure entry exceeds twice that limit
- **THEN** the failure add is rejected for exceeding the limit

### Requirement: Replace semantics and lookup normalization
Replacing an entry SHALL normalize `oldText`, require non-empty inputs, match decoded entries by substring, replace exactly the matched entry (or all distinct project-scoped failure copies) preserving `created` and project metadata, and fail on ambiguity or enforced cap overflow.
#### Scenario: Replace updates content and preserves created metadata
- **WHEN** an existing entry is replaced with new content
- **THEN** the result succeeds with message `Entry replaced.`, the file no longer contains the old text, the new text is present, and the metadata `created` value is preserved while `last` becomes today
#### Scenario: Lookup normalization handles pasted search lines
- **WHEN** `oldText` has multiple lines, a leading pasted-search prefix (`<icon> scope=global|scope=project:<name> [target=<target>] `), any single leading non-space token followed by a bracketed label and whitespace, a leading `[target=<target>] ` label, or an immediately repeated bracket label such as `[correction] [correction]`
- **THEN** normalization keeps only the first non-empty line and strips those prefixes/labels before matching
- **AND** `npm [lock] file` normalizes to `file`, and a pasted normal or failure search line matches the corresponding stored entry
#### Scenario: Replace rejects empty inputs
- **WHEN** `oldText` or `newContent` is empty or whitespace
- **THEN** the result fails with `old_text cannot be empty.` or `new_content cannot be empty. Use 'remove' to delete entries.` respectively
#### Scenario: Replace reports no match and multiple matches
- **WHEN** `oldText` matches no entry, or matches two different entries
- **THEN** the result fails with `No entry matched '<oldText>'.` or `Multiple entries matched '<oldText>'. Be more specific.` respectively
- **AND** the multiple-match failure includes two `matches` previews derived from metadata-stripped entry text
#### Scenario: Replace replaces all distinct scoped failure copies
- **WHEN** the same failure text exists under `project-a` and `project-b` and is replaced
- **THEN** both entries are updated while keeping their distinct `project64` scopes and original `created` dates
#### Scenario: Enforced replacement cap is rejected
- **WHEN** a replacement would make encoded usage exceed the enforced limit
- **THEN** the failure is `Replacement would put memory at <newTotal>/<limit> chars. Shorten or remove other entries first.` and the file is unchanged

### Requirement: Whole-entry replacement validation
Replacing an entry SHALL refuse content that omits any sibling fact: for multi-line entries each non-empty line is a unit, and for single-line entries each sentence split after `.`/`!`/`?`/`;` plus whitespace or CJK `。`/`！`/`？`/`；` is a unit; omitted units SHALL fail with `Refusing replace`.
#### Scenario: Multi-line fragment replacement is refused
- **WHEN** a multi-line entry (`Name`, `OS`, `Preference`) is replaced using only the `Name` line and its value
- **THEN** the replacement fails with `Refusing replace: the matched entry has 3 lines, but 'content' does not include 2 of them`
- **AND** the original sibling lines remain stored
#### Scenario: Single-line multi-sentence fragment is refused
- **WHEN** a one-line entry with three sentences is replaced by editing one sentence without including the sibling sentences
- **THEN** the failure reports `3 sentences` and the original entry remains unchanged
#### Scenario: Full single-line replacement is accepted
- **WHEN** a one-line multi-sentence replacement includes every original sentence while editing one
- **THEN** the replacement succeeds and the updated entry is stored
#### Scenario: CJK sentences split without spaces
- **WHEN** a one-line CJK entry with three `。`-terminated facts is partially replaced
- **THEN** it is treated as three sentences and refused
#### Scenario: Multiline full replacement is accepted
- **WHEN** a multi-line entry is replaced with content containing all original lines (with one edited)
- **THEN** the replacement succeeds and metadata is stripped from comparison
#### Scenario: Batch plan enforces the same rule
- **WHEN** a batch mutation plan replace would drop sibling facts
- **THEN** the plan fails with `Refusing replace` and file bytes remain unchanged

### Requirement: Replacement duplicate protection
Replacement SHALL fail with `Replacement would create a duplicate entry.` when the new text equals another entry in the same target/scope, while allowing identical-text no-op replacement, preserving distinct project-scoped failure copies, and allowing an earlier explicit remove in a plan to clear the conflict.
#### Scenario: Replacing with another entry's body is refused
- **WHEN** an entry is replaced with the exact trimmed body of a different existing entry in the same target/scope, in either a single replacement or a one-operation plan
- **THEN** the result fails with a duplicate error, the observer is notified with the unchanged entries, and the file bytes are unchanged
#### Scenario: No-op replacement and distinct replacement are allowed
- **WHEN** an entry is first replaced with its own text and then with new distinct text
- **THEN** both operations succeed
#### Scenario: Distinct project-scoped failure copies may share text
- **WHEN** failure entries in projects `a` and `b` have different bodies and one is replaced with the other's body
- **THEN** both distinct scoped copies exist
#### Scenario: One colliding failure scope rejects the replacement
- **WHEN** matched failure copies in projects `a` and `b` are replaced with text that already exists in project `b`
- **THEN** the whole replacement fails and the file is unchanged
#### Scenario: Shrinking plan rolls back on collision
- **WHEN** a plan with a strict-shrink requirement removes an entry and then a replacement collides
- **THEN** the plan fails, the earlier removal is not committed, and all original entries and file bytes remain
#### Scenario: Explicit remove before replace resolves the collision
- **WHEN** a plan removes the conflicting entry before replacing another with that text
- **THEN** the plan succeeds and the final scope contains the replacement

### Requirement: Remove semantics
Removing SHALL normalize `oldText`, reject empty input with `old_text cannot be empty.`, delete every decoded entry matching it by substring (including all distinct project-scoped failure copies), report ambiguity or no match, return `Entry removed.`, and leave an empty file when no entries remain.
#### Scenario: Remove deletes only the matched entry
- **WHEN** one of two entries is removed by a matching substring
- **THEN** the result succeeds with message `Entry removed.`, `entry_count` is 1, and only the other entry remains in the file
#### Scenario: Remove reports no match and empty input
- **WHEN** `oldText` matches nothing or is whitespace
- **THEN** the result fails with `No entry matched '<oldText>'.` or `old_text cannot be empty.`
#### Scenario: Ambiguous remove is rejected
- **WHEN** `oldText` matches two different entries
- **THEN** the result fails with `Multiple entries matched '<oldText>'. Be more specific.` and includes metadata-stripped `matches` previews
#### Scenario: Pasted search lines work for removal
- **WHEN** pasted normal or failure search-result lines (including duplicated `[correction] [correction]`) are used as `oldText`
- **THEN** the corresponding stored entries are removed
#### Scenario: All scoped failure copies are removed
- **WHEN** the same failure text exists under two project scopes and is removed
- **THEN** both copies are removed and the failure file is empty

### Requirement: Atomic mutation plans
A batch mutation plan SHALL apply add, replace, and remove operations sequentially to a draft and publish atomically only if every operation and final constraint succeeds, returning `Applied <N> memory operations atomically.`; any failure SHALL leave disk and in-memory state unchanged and notify the mutation observer once with the final entries.
#### Scenario: Dependent operations publish one final state
- **WHEN** a plan replaces an entry, removes the replacement, and adds a new entry
- **THEN** the plan succeeds with `Applied 3 memory operations atomically.`, the file contains only the surviving entries, and the observer is called once with that final list
#### Scenario: Late failure rolls back earlier operations
- **WHEN** a plan removes and adds entries and then a later replacement matches nothing
- **THEN** the plan fails with `No entry matched`, disk bytes equal the pre-plan bytes, and in-memory entries are unchanged
#### Scenario: Invalid plans publish nothing
- **WHEN** plans are empty, add empty content, add a duplicate, remove with empty `oldText`, remove a missing text, or replace ambiguous text
- **THEN** each fails with `at least one operation`, `add requires content`, `duplicate entry`, `remove requires old_text`, `No entry matched`, or `Multiple entries matched` respectively and the file remains unchanged
#### Scenario: Plan content scanning and cap enforcement
- **WHEN** a plan adds or replaces unsafe content or its final total exceeds the enforced cap
- **THEN** the plan fails (scanner error or `Memory mutation plan would put memory at <total>/<limit> chars.`) and file bytes remain unchanged
#### Scenario: Plan replaces preserve metadata and failure scopes
- **WHEN** a plan replaces scoped failure copies
- **THEN** `created` dates and both project scopes are preserved
#### Scenario: Failure plan adds format and deduplicate by project
- **WHEN** failure adds are planned for `project-a`, `project-b`, and again for `project-a` with a category and failure reason
- **THEN** the first two succeed with `[<category>] <content> — Failed: <reason>` and respective `project64` scopes, and the third fails as a duplicate
- **AND** plan failure adds accept only category, failure reason, and project; tool-state and corrected-to segments are not part of plan adds
#### Scenario: Strict-shrink plan requirement
- **WHEN** a plan produces a final size equal to or larger than the original while requesting a strict shrink
- **THEN** it fails with `Memory mutation plan did not shrink the target (<old> -> <new> chars).` and changes nothing

### Requirement: Overflow strategies and capacity errors
The overflow strategy SHALL be `memoryOverflowStrategy` or derive from `autoConsolidate` (`auto-consolidate` when true, `reject` when false); `fifo-evict` SHALL evict oldest file-order entries to fit new content, while `reject` and `auto-consolidate` SHALL fail with the capacity error including target, usage, entry count, and decoded entries.
#### Scenario: FIFO eviction removes oldest entries
- **WHEN** two entries exist near the limit and a third is added with `fifo-evict`
- **THEN** the result succeeds with `Memory updated. Rotated 1 older entry to stay within the limit.`, `evicted_entries` contains the first decoded entry, `evicted_count` is 1, and the file holds the second and new entries in order
#### Scenario: New entry larger than the limit cannot evict
- **WHEN** `fifo-evict` is configured and the encoded new entry alone exceeds the limit
- **THEN** the result fails with the capacity error and existing entries remain on disk
#### Scenario: Capacity error format includes decoded entries
- **WHEN** `reject`, `fifo-evict` (unfittable entry), or `auto-consolidate` refuses an add for capacity
- **THEN** the result has `success: false`, target, usage `<current>/<limit> chars`, `entry_count`, and `entries` decoded from metadata-stripped text
- **AND** the error is `Memory at <current>/<limit> chars. Adding this entry (<n> chars) would exceed the limit. Replace or remove existing entries first (see the entries list below), then retry this add — all in this turn.`
#### Scenario: Reject never invokes consolidation
- **WHEN** `memoryOverflowStrategy` is `reject` and a consolidator is registered
- **THEN** an over-limit add fails and the consolidator is never called
#### Scenario: Strategy derives from autoConsolidate when unset
- **WHEN** `memoryOverflowStrategy` is omitted
- **THEN** `autoConsolidate: true` behaves as `auto-consolidate` and `autoConsolidate: false` behaves as `reject`

### Requirement: Cap-enforced auto-consolidation grace
When the cap is enforced and strategy is `auto-consolidate`, an overflow SHALL record a per-target overflow time and invoke the configured consolidator only after `overflowGraceMs` (default 180000 ms) has elapsed; duplicates SHALL not restart grace, successful writes SHALL clear it, and a successful consolidation SHALL reload and retry the add once.
#### Scenario: Consolidation is deferred inside the grace window
- **WHEN** two over-limit adds occur within `overflowGraceMs`
- **THEN** both fail with errors matching `deferred` (including `Automatic consolidation is deferred for <ms>ms after overflow so you can consolidate '<target>' manually first — retry after the grace window.`) and the consolidator is called zero times
#### Scenario: Consolidation runs after the grace expires
- **WHEN** the first overflow is followed by an add after `overflowGraceMs`
- **THEN** the consolidator is called once and the add failure includes the consolidator error under `Auto-consolidation attempted but failed: <reason>`
#### Scenario: Duplicate add does not restart grace
- **WHEN** the grace window expires and a duplicate add is performed before the next overflowing add
- **THEN** the consolidator still runs on the overflowing add
#### Scenario: Successful manual write clears grace
- **WHEN** a replacement succeeds after an overflow and another over-limit add is attempted
- **THEN** the new add is deferred again and the consolidator is not called
#### Scenario: Deferred and partial consolidation results are surfaced
- **WHEN** the consolidator reports that another session is consolidating, or reports partial progress with an error
- **THEN** the failure tells the caller another session is consolidating that target or includes the partial note respectively

### Requirement: Policy-only overflow episodes and sweep
In `policy-only` mode, when a consolidator is registered and strategy is `auto-consolidate`, successful mutations that change the target SHALL record episodes in `.overflow-episodes.json` keyed by canonical storage identity, add and failure-add results SHALL append advisories, and the lifecycle sweep SHALL act after `overflowGraceMs` once per episode with a 1800000 ms cooldown; sidecar failures SHALL never fail writes.
#### Scenario: Policy-only overflow path is gated
- **WHEN** a consolidator is not registered, strategy is not `auto-consolidate`, or mode is not `policy-only`
- **THEN** no overflow episode or advisory is recorded and the lifecycle sweep performs no work
#### Scenario: Episodes are recorded on crossing and add advice describes state
- **WHEN** a policy-only add first crosses above its goal
- **THEN** an entry keyed by the target's canonical storage identity is stored as `{openAt: <now>, cooldownUntil: 0}` and the success message ends with `Over the policy-only budget (<usage>/<goal> chars) — an overflow episode is recorded; auto-consolidation runs at the next session start, not on this write.`
- **AND** subsequent over-goal adds while the episode remains open do not re-open it and append the same episode-recorded advisory
#### Scenario: Cooldown and fallback advisory variants
- **WHEN** the sidecar shows an active cooldown and the store is over goal
- **THEN** add advice ends with `Over the policy-only budget (<usage>/<goal> chars) — consolidation ran recently, so the next episode arms after the cooldown; nothing is consolidated inline.`
- **AND** when no open episode or active cooldown is present while building advice for an over-goal store, it ends with `Over the policy-only budget (<usage>/<goal> chars) — consolidation is never run inline on a write.`
#### Scenario: Replacements and plans record episodes without advisories
- **WHEN** a policy-only replacement, removal, or batch plan succeeds while the gate is active
- **THEN** it opens or closes the episode bookkeeping like an add but adds no advisory to its result message
#### Scenario: Sweep waits for grace and acts once
- **WHEN** the lifecycle sweep runs before the episode is `overflowGraceMs` old, then after the grace expires
- **THEN** the first sweep reports `attempted: 0`, and the second calls the consolidator once, closes the episode (`openAt: null`), sets `cooldownUntil` to 1800000 ms from now, and reports `attempted: 1` with failures counted separately from deferred runs
#### Scenario: Cooldown prevents re-arming
- **WHEN** an add is made after the sweep closed the episode and stamped the cooldown
- **THEN** the add succeeds with the cooldown advisory and a second sweep reports `attempted: 0`
#### Scenario: Usage at or below goal closes an open episode
- **WHEN** a successful mutation leaves usage at or below the goal while an episode is open
- **THEN** the sidecar sets that identity's `openAt` to `null`
#### Scenario: Sidecar is safe and write failures do not fail mutations
- **WHEN** the sidecar is missing, corrupt JSON, or cannot be written during episode bookkeeping
- **THEN** missing/corrupt state is treated as empty, writes use a temp file plus rename, inactive rows (`openAt: null` and `cooldownUntil: 0`) are dropped, and the memory mutation still succeeds

### Requirement: Frozen prompt snapshot and prompt blocks
Loading a store SHALL capture a frozen snapshot of metadata-stripped memory and user entries. Prompt rendering SHALL render those two blocks and any injected failures in `<memory-context>` fences; failure injection is computed live from current failure entries and honors enabled, max age (7 days), and max entries (5), while project blocks render live raw entries including metadata comments.
#### Scenario: Memory and user snapshot stays frozen after an add
- **WHEN** entries are loaded and then a new entry is added
- **THEN** rendered memory and user prompt blocks remain unchanged and do not include the new entry until the next load
#### Scenario: Failure and project blocks render live state
- **WHEN** a failure is added or a project store entry changes after loading
- **THEN** the next rendered failure section or project block reflects the change immediately, because failure injection is computed live and project blocks read live raw entries
#### Scenario: Empty store returns empty prompt
- **WHEN** no memory, user, or injected failure entries exist
- **THEN** the rendered prompt is an empty string
#### Scenario: Each block is fenced with its own headers
- **WHEN** memory, user, and injected failure entries exist
- **THEN** each present block is wrapped in its own `<memory-context>` ... `</memory-context>` fence with `PERSISTENT MEMORY`, `NOT new user input`, and `END MEMORY` text
- **AND** memory and user blocks use headers `MEMORY (your personal notes) [<usage>]` and `USER PROFILE (who the user is) [<usage>]`, and the failure block uses header `RECENT FAILURES & LESSONS (learn from these):`
#### Scenario: Recent failures are injected newest-first with defaults
- **WHEN** six recent failure entries exist
- **THEN** the failure block includes `• ` bullets for the five newest entries in reverse file order and omits the oldest entry
#### Scenario: Failure injection options are respected
- **WHEN** `failureInjectionEnabled` is false, `failureInjectionMaxEntries` is 0 or 2, or `failureInjectionMaxAgeDays` is 2 and one failure is 3 days old
- **THEN** failure injection is omitted when disabled or limit 0, only the newest 2 entries are included at limit 2, and the 3-day-old failure is excluded at max age 2
#### Scenario: Project block renders live raw project entries
- **WHEN** a project store with entries renders its project block for `demo-project`
- **THEN** the result is fenced, includes `PROJECT MEMORY: demo-project [<usage>]`, and contains the live raw entries including their metadata comments
- **AND** the result is an empty string when the project store has no entries

### Requirement: External-write conflict detection and retries
The store SHALL detect external file modifications by content fingerprint before and after publishing and retry the mutation against disk truth up to two times instead of overwriting; exhausted retries SHALL fail with the repeated-change error, and the mutation observer SHALL be notified with final disk entries whenever a mutation returns a result.
#### Scenario: Same-size external rewrite is preserved
- **WHEN** a file is externally rewritten to different content of the same byte length and then an add, replacement, or removal runs
- **THEN** the operation observes the rewritten text and the final file contains the external content plus the operation's effect
#### Scenario: External writes around publish are preserved
- **WHEN** an external append lands immediately before publication or after the final fingerprint read
- **THEN** both the external change and the local mutation survive
#### Scenario: Truncated disk is reloaded before adding
- **WHEN** the file is truncated externally after entries were loaded
- **THEN** the next add reports disk-backed usage and `entry_count: 1` with only the new entry
#### Scenario: Failed save is not committed later
- **WHEN** an add, replacement, or removal save throws
- **THEN** the next successful mutation's file excludes the failed mutation's content
#### Scenario: Exhausted retries report a conflict and reconcile observer
- **WHEN** every fingerprint read is made to mismatch so retries are exhausted
- **THEN** the result fails with `Memory file changed repeatedly during this update. No external changes were overwritten. If you edited the file manually, re-run the memory tool or /memory-sync-markdown after the file is stable.`
- **AND** both the stored entries and observer receive the final disk entries
#### Scenario: Observer runs when add fails
- **WHEN** an add fails after disk truncation near capacity
- **THEN** the observer is still invoked with the zero disk entries and stored entries match disk
#### Scenario: Observer warning attaches to success
- **WHEN** a mutation succeeds and the observer returns a warning string
- **THEN** the result exposes `warning`, appends ` Warning: <warning>` to `message`, and includes it in `warnings`

### Requirement: Atomic publish, recovery snapshots, and retention
Publishing SHALL use a temp file beside the target, hard-link creation for missing files, and either reuse a recovery snapshot modified within 60 minutes or displace the existing file to `.<file>.recovery-<timestamp>-<uuid>` before linking new content; failures SHALL restore the authoritative file and preserve displaced or conflicting copies.
#### Scenario: Rapid writes reuse one recovery snapshot and interval creates a new one
- **WHEN** ten rapid adds run after an existing file, then the recovery snapshot's mtime is aged past 60 minutes and another add runs
- **THEN** rapid writes leave at most two `.recovery-` files and the post-interval write creates an additional snapshot
#### Scenario: Expired active snapshots are retired except the newest
- **WHEN** an active recovery snapshot older than the 7-day active grace exists alongside a newer active snapshot and a write triggers pruning
- **THEN** the older snapshot is retired to a `.retired-` file with its content retained
- **AND** the newest active snapshot is never retired for age alone while within the count and byte budget
#### Scenario: Pruning does not follow symlinks
- **WHEN** a generated-name recovery or conflict path is a symlink to a file outside the store
- **THEN** the symlink and outside file are untouched while regular artifacts are pruned
#### Scenario: Active, retired, and conflict bounds hold
- **WHEN** more than 32 active recovery snapshots, 40 retired snapshots including one older than 30 days, or 40 large conflict artifacts including one older than 30 days exist
- **THEN** regular active recovery files stay within 32 files and 64 MiB total while keeping the newest, and retired artifacts stay within 32 files, 64 MiB total, and vanish past 30 days
- **AND** conflict artifacts stay within 32 files and 64 MiB total and vanish past 30 days
- **AND** pruning accounts for the upcoming displaced snapshot's bytes before publishing and prunes again after publishing
#### Scenario: Ongoing displaced write is captured in recovery
- **WHEN** an editor writes through an open descriptor to the displaced file after displacement
- **THEN** the write is preserved in the recovery snapshot while the new published content remains authoritative
#### Scenario: Displaced original survives failed verification and preservation failure restores it
- **WHEN** either displaced verification stage throws, or conflict preservation throws during rollback
- **THEN** the authoritative file contains the original content and the displaced original is recoverable in a recovery or conflict artifact
#### Scenario: Rollback never deletes a recreated editor file
- **WHEN** an editor recreates the target path during a failing publish
- **THEN** the editor's recreated file remains after rollback
#### Scenario: Published-link cleanup failure still commits and observes
- **WHEN** removing the published temporary link throws after publishing
- **THEN** the mutation succeeds, the observer runs, and the new content is on disk

### Requirement: Symlink canonicalization
Storage paths SHALL be canonicalized component-by-component through symlinks, resolving dangling targets and limiting traversal to 40 hops; loops SHALL fail with `ELOOP` and `Symbolic link loop detected while resolving <input>` before mutation or open, while writes SHALL update the canonical target and preserve links.
#### Scenario: File symlink target is updated without replacing the link
- **WHEN** `MEMORY.md` is a symlink to a file in another directory and a store mutates it
- **THEN** the real target receives the change and the symlink still exists as a symlink
#### Scenario: Dangling relative symlink target is created
- **WHEN** `MEMORY.md` is a dangling relative symlink and content is added
- **THEN** the target is created through the link and the link remains a symlink
#### Scenario: Symlink loop is rejected
- **WHEN** `MEMORY.md` and `USER.md` link to each other or database files form a loop
- **THEN** loading or opening fails with a symlink loop error before writing
- **AND** directory and file aliases for the SQLite database resolve to the same canonical target and repair without replacing symlink paths

### Requirement: Cross-process Markdown mutation lock
Every Markdown mutation SHALL hold a cross-process lock keyed `mutation:<canonical target path>` in a shared SQLite lock database with a 5000 ms wait, 10 ms poll, and 300000 ms stale threshold; same-target mutations SHALL serialize, different targets SHALL run concurrently, timeout SHALL fail with `Memory mutation already in progress for <identity>`, and an already-aborted cancellation SHALL fail with `Memory mutation cancelled.` without writing.
#### Scenario: Lock database location
- **WHEN** a mutation locks a canonical file path
- **THEN** `mutation:<canonical target path>` leases live in `.pi-hermes-locks.sqlite` under the parent of the store directory (the agent root for the global store, the projects root for project stores)
#### Scenario: Same canonical target mutations serialize
- **WHEN** two store instances concurrently add different entries to the same `MEMORY.md`
- **THEN** both operations complete and both entries are present in the final file
#### Scenario: Different targets mutate concurrently
- **WHEN** a `memory` mutation is held open while a `user` mutation runs
- **THEN** the user mutation completes without waiting for the memory mutation
#### Scenario: Release failure is recovered before next acquire
- **WHEN** the first three release deletes fail and a second lock is later acquired
- **THEN** the first operation still returns its committed result and the second acquisition succeeds after retrying the release
#### Scenario: Wait timeout and cancellation are reported
- **WHEN** the lock remains held beyond the 5000 ms wait
- **THEN** acquisition fails with `Memory mutation already in progress for <canonical identity>`
- **AND** when the caller's cancellation signal is already aborted before a mutation attempt, it fails with `Memory mutation cancelled.` and writes nothing

### Requirement: Atomic lock coordinator
Lease-based locking SHALL grant exclusive token leases per lock key across processes using SQLite lock rows with a 5000 ms busy timeout, WAL mode, and mode `0600` when newly created; liveness, incarnation, and stale-threshold rules SHALL govern takeover, leases SHALL support renewal, ownership checks, and token-fenced release, and failed releases SHALL queue for retry before the next acquisition.
#### Scenario: Live owners and distinct keys are independent
- **WHEN** one holder acquires key `first` with time-based takeover disabled and then tries `first` and `second`
- **THEN** the second acquisition of `first` returns null and `second` succeeds
#### Scenario: Stale token cannot release or renew a successor
- **WHEN** a lease is taken over by a successor and the old lease attempts release or renewal
- **THEN** the successor's lock remains, release does not delete it, renewal returns false, and the ownership check is false for the old token while true for the successor
#### Scenario: Dead process and PID reuse are handled
- **WHEN** a lock row's holder process is dead or its live incarnation differs from the stored incarnation
- **THEN** a contender reclaims the lock, while a reused-PID contender does not take over the original incarnation before that change
#### Scenario: Unknown incarnation is conservatively handled
- **WHEN** the owner's or probe's incarnation is unavailable and the owner is alive
- **THEN** the owner is kept until a positive stale threshold has elapsed since acquisition; a disabled threshold (0) never time-reclaims it
#### Scenario: Renew keeps a long holder from being stolen
- **WHEN** a lease older than a contender's stale threshold is renewed successfully
- **THEN** a contender with that smaller threshold cannot reclaim it
#### Scenario: Failed release and failed transaction recover
- **WHEN** release deletion throws three times or COMMIT/ROLLBACK throws on the cached connection
- **THEN** the next acquisition succeeds by retrying the pending release and/or reopening the connection without "transaction within a transaction" failure
#### Scenario: Dead lock rows are collected with grace
- **WHEN** a lock row for a dead pid is older than 60 seconds and any key is acquired
- **THEN** that dead row is deleted while a just-acquired dead row and a live own-pid row are kept, and sweeping happens at most once per 60 seconds per holder
#### Scenario: Shared holders and lazy incarnation probe
- **WHEN** the locking module is imported and then lock databases are requested through equivalent resolved paths
- **THEN** import does not spawn or probe the process incarnation, construction probes it once, equivalent resolved paths reuse one holder, and closing all handles on shutdown drops every open lock connection

### Requirement: Recovery maintenance sweep
The recovery maintenance sweep SHALL apply snapshot retention to the global and eligible project store directories without touching memory files and return `{storesMaintained, failedStores}`; it SHALL skip symlinked/hidden directories and `skills`, and repeated sweeps SHALL be idempotent.
#### Scenario: Dormant store snapshots are bounded without a write
- **WHEN** a project directory contains 40 active recovery snapshots and no memory file is written
- **THEN** the sweep reports both stores maintained and no failures, and leaves at most 32 recovery snapshots totaling at most 64 MiB and at most 32 retired snapshots
#### Scenario: Expired retired snapshots are removed
- **WHEN** a dormant store contains a retired snapshot older than 30 days and a fresh retired snapshot
- **THEN** the stale file is deleted and the fresh file remains
#### Scenario: All eligible project directories are swept
- **WHEN** two project directories contain excess `USER.md` recovery snapshots
- **THEN** directory enumeration returns the global directory and both project directories, and both are pruned
#### Scenario: Symlinked project directories are skipped
- **WHEN** a project directory entry under the projects root is a symbolic link
- **THEN** it is not enumerated and its files are untouched
#### Scenario: Repeated sweeps are idempotent
- **WHEN** the maintenance sweep runs twice consecutively
- **THEN** both runs report no failed stores and the store directory contents are unchanged by the second run

### Requirement: SQLite schema and connection behavior
Opening SQLite storage SHALL lazily create `<memoryDir>/sessions.db` through canonical path resolution, configure connections with `busy_timeout=5000`, WAL, `wal_autocheckpoint=1000`, `journal_size_limit=5242880`, and foreign keys, checkpoint-truncate the WAL on close, and create the schema with trigram FTS tables, sync triggers, indexes, and target/category constraints.
#### Scenario: Database is created lazily in the configured directory
- **WHEN** existence is checked before first database access and then access occurs
- **THEN** the file exists only after access, resides at `<memoryDir>/sessions.db`, and nested parent directories are created
#### Scenario: Repeated access returns the same connection
- **WHEN** database access is requested twice without closing
- **THEN** the same database connection is returned
#### Scenario: Concurrent writer is waited for
- **WHEN** another process holds an immediate write transaction briefly
- **THEN** a write through the database layer waits up to the busy timeout and succeeds instead of failing immediately
#### Scenario: Initialization guard prevents file creation
- **WHEN** a configured initialization guard throws before first access
- **THEN** database access throws the guard error and the database file does not exist
#### Scenario: Schema includes tables, indexes, FTS trigram tables, and triggers
- **WHEN** the database opens fresh
- **THEN** tables `extension_metadata`, `sessions`, `session_files`, `messages`, and `memories` exist with `message_fts` and `memory_fts` using `tokenize='trigram'`, indexes include `idx_memories_scope_content` (used for exact scope lookups), and triggers `messages_ai/ad/au` and `memories_ai/ad/au` synchronize the FTS tables
#### Scenario: Constraints restrict target and category values
- **WHEN** memories rows are inserted
- **THEN** `target` accepts only `memory`, `user`, or `failure` and `category` accepts only `failure`, `correction`, `insight`, `preference`, `convention`, or `tool-quirk`
#### Scenario: WAL, busy timeout, and foreign keys are configured
- **WHEN** the database is open
- **THEN** `journal_mode` is `wal`, `busy_timeout` is 5000, `wal_autocheckpoint` is 1000, `journal_size_limit` is 5242880, and `foreign_keys` is 1 with violations rejected
- **AND** the closed-session check matches only the exact message `Memory session has shut down` (not prefixed or arbitrary error text)
#### Scenario: Close truncates the WAL
- **WHEN** many writes populate the WAL and the database is closed repeatedly
- **THEN** the `-wal` file size becomes 0 and repeated closes are safe

### Requirement: SQLite legacy and FTS schema migrations
Startup SHALL idempotently migrate legacy schemas — adding missing memory, session, projection, and custom-type columns, backfilling `sessions.project`, rebuilding the legacy `memories` target CHECK to allow `failure`, and migrating unicode61 FTS tables to trigram once under `fts5_tokenizer_version=trigram-v1` with up to 3 busy retries and an actionable timeout.
#### Scenario: Legacy memories and sessions columns are added
- **WHEN** a legacy `memories` table lacks `category`/failure/hit columns or `sessions` lacks `project`
- **THEN** opening adds `project`, `category`, `failure_reason`, `tool_state`, `corrected_to`, `hit_count` (default 0), `last_hit_at`, `sessions.project`, `session_files.projection`, and `messages.custom_type`
- **AND** `sessions.project` is backfilled from the `cwd` basename or `unknown` while existing rows and content are preserved
#### Scenario: Legacy target CHECK constraint is rebuilt
- **WHEN** a legacy `memories` table has `CHECK (target IN ('memory', 'user'))` and a failure entry is inserted after migration
- **THEN** the insert succeeds, original rows are preserved, and the four memory indexes (`idx_memories_project`, `idx_memories_target`, `idx_memories_category`, `idx_memories_scope_content`) exist
#### Scenario: FTS tokenizer migration preserves indexed data
- **WHEN** an existing database has unicode61 FTS tables and is reopened
- **THEN** both `message_fts` and `memory_fts` use the trigram tokenizer, the metadata key `fts5_tokenizer_version` is `trigram-v1`, and pre-existing CJK rows remain searchable
#### Scenario: Concurrent tokenizer migration is awaited and rechecked
- **WHEN** the first `BEGIN IMMEDIATE` hits busy and the metadata changes while waiting
- **THEN** the migration retries, rechecks completion under the write lock, commits without dropping/rebuilding again, and evidence shows the retry occurred
#### Scenario: Persistent migration lock fails with actionable error
- **WHEN** `BEGIN IMMEDIATE` returns busy on all 3 attempts
- **THEN** startup throws `Timed out waiting for the FTS tokenizer migration lock after 3 attempts. Close the other Pi process and retry.`

### Requirement: SQLite Markdown mirror sync and scope reconciliation
Markdown entries SHALL mirror into SQLite with exact identity `(project, target, category, content)`; reconciling one target+project scope SHALL make that scope authoritative, leave sibling scopes untouched, skip unchanged scopes via an `mdsync:v1:` sha256+entryCount fingerprint, support forced repair, and degrade only on FTS5 errors while propagating corruption.
#### Scenario: Sync deduplicates exact identities and merges dates
- **WHEN** the same trimmed content, target, project, and category are synced twice into SQLite
- **THEN** the first inserts, the second reports an existing row, and only one row exists
- **AND** updating an existing row keeps the earliest `created`, latest `last_referenced`, and fills missing category/failure fields
#### Scenario: Markdown failure metadata and multiline content are parsed
- **WHEN** a failure entry with `[<category>]`, ` — Failed: `, ` — Tool state: `, ` — Corrected to: `, and a metadata comment is parsed or synced
- **THEN** category, failure reason, tool state, corrected-to, created, last_referenced, and multi-line content are stored, and project scope is derived only from `project64`
#### Scenario: Spoofed project text does not set project scope
- **WHEN** failure content contains literal ` — Project: other-project` without `project64` metadata, or global memory/user metadata contains an embedded `project64`
- **THEN** failure rows have null project, global memory/user scopes stay null, and no row exists for the spoofed project
#### Scenario: Reconcile prunes only its exact scope
- **WHEN** a global `memory` scope is reconciled while absent/duplicate memory rows and unrelated global `user` and project `memory` rows exist
- **THEN** only absent/duplicate rows in the exact target+project scope are deleted and unrelated scopes remain untouched
#### Scenario: Fingerprint skips unchanged scopes and forced repair fixes drift
- **WHEN** reconciliation runs twice unchanged, or SQLite content drifts without changing row count, or the FTS index loses a row
- **THEN** unchanged scopes skip with no writes, count-preserving drift is skipped by normal reconciliation but repaired by a forced reconcile, and forced reconcile restores search visibility from markdown
- **AND** the stored fingerprint is JSON `{"sha256": "<hex>", "entryCount": <n>}` under key `mdsync:v1:` + JSON `["<target>", <project>]`
#### Scenario: Emptied scope drops rows and fingerprint
- **WHEN** a project scope is reconciled with an empty entry list
- **THEN** its rows and its `mdsync:v1:` fingerprint are deleted and a second empty reconcile writes nothing
#### Scenario: Malformed fingerprint is treated as a miss
- **WHEN** the stored fingerprint is invalid JSON or has extra or missing properties
- **THEN** reconciliation runs and rewrites a valid `{sha256, entryCount}` object without inserting duplicate rows
#### Scenario: FTS5 error degrades without writing a fingerprint
- **WHEN** a genuine FTS5 query/index error occurs while reconciling a scope (including during a memory insert/update)
- **THEN** the result has `degraded: true` and `degradedReason`, counts are zero, a warning is logged with `/memory-sync-markdown` guidance, and no fingerprint is written
#### Scenario: Failure scopes aggregate and keep first degraded reason
- **WHEN** failure-scope reconciliation processes multiple project scopes and more than one degrades
- **THEN** counts aggregate across scopes, the first degraded reason is retained, and entries are split by `project64` across markdown and stored failure scopes
#### Scenario: Corruption propagates and reconciliation retries after rebuild
- **WHEN** the database file is corrupt during reconciliation
- **THEN** corruption errors do not match the FTS5 classifier, recovery quarantines and rebuilds the database, and the retry persists the markdown entry because rebuilt databases strip `mdsync:v1:` fingerprints
#### Scenario: Synced replace and remove escape wildcards and normalize pasted lines
- **WHEN** synced replacement or removal matches `100%_safe` or a pasted `memory_search` line
- **THEN** `%` and `_` are treated literally, pasted search lines are normalized, literal matching entries change, and `100XXsafe` or unrelated content stays untouched
- **AND** exact removal matches trimmed full content for eviction cleanup

### Requirement: Search-hit usage tracking
Recording a search hit SHALL increment `hit_count` and set `last_hit_at` to today for each given memory id in one batch (no-op on empty), and usage-signal lookup SHALL return a content-keyed map of `{hits, lastHit}` for rows with `hit_count > 0` scoped exactly by target and project.
#### Scenario: Hits increment exactly once per call
- **WHEN** a search hit is recorded for a row id
- **THEN** `hit_count` increases by 1 and `last_hit_at` is today's UTC date
#### Scenario: Empty id list is a no-op
- **WHEN** a search hit is recorded with an empty id list
- **THEN** no rows change and no error is thrown
#### Scenario: Counters are independent per scope
- **WHEN** two rows in different target/project scopes are recorded or queried
- **THEN** each scope's signals contain only its own hits, with null project meaning global
#### Scenario: Deleted rows drop their counters
- **WHEN** a row with recorded hits is deleted
- **THEN** its usage signal is absent and the query does not fail
#### Scenario: Signals omit zero-hit rows and key by content
- **WHEN** usage signals are read on a scope with one hit row and one unhit row, or duplicate content rows
- **THEN** only rows with `hit_count > 0` appear, keyed by trimmed content with `{hits, lastHit}` for the first matching row
#### Scenario: Signals survive reopen and legacy migration
- **WHEN** the database is closed and reopened, or migrated from a legacy target constraint
- **THEN** `hit_count` and `last_hit_at` values remain intact
#### Scenario: Search results themselves are unaffected
- **WHEN** search runs with hit recording enabled
- **THEN** result rows and ordering remain unchanged while counters are recorded only for returned entries

### Requirement: Database corruption recovery, circuit breaker, and fencing
Corruption errors SHALL trigger serialized recovery under a `recovery:<canonical db path>` lease in `<memoryDir>/.pi-hermes-locks.sqlite`: reuse a healthy database, rebuild readable rows into a fresh schema with FTS rebuild and integrity verification, or quarantine files and recreate empty; operations SHALL retry once, failures SHALL feed a circuit breaker, and lease loss SHALL abort destructive renames.
#### Scenario: Corrupt database is rebuilt with readable rows preserved
- **WHEN** a database with sessions, messages, and a memory has a recoverable corrupt index page and is reopened
- **THEN** recovery reports `strategy: 'rebuilt'` with recovered row counts for `extension_metadata`, `sessions`, `messages`, `session_files`, and `memories`, quarantines the corrupt file to `sessions.db.corrupt-<iso>-<pid>-<nonce>`, preserves all readable rows, passes `quick_check`, and runs a fresh integrity scan after a close/reopen
#### Scenario: Unrecoverable database is recreated empty
- **WHEN** the database file contains non-SQLite garbage
- **THEN** recovery reports `strategy: 'recreated-empty'`, creates a fresh empty schema at the path, quarantines the corrupt files, and database counts return zero
#### Scenario: Startup scan can be disabled
- **WHEN** `quickCheckOnOpen` is disabled and a corrupt index page exists
- **THEN** open does not recover, reads and writes still work, and no recovery is recorded
#### Scenario: A corrupt operation is retried once after self-healing
- **WHEN** an operation wrapped for corruption recovery throws a corruption error on its first attempt
- **THEN** recovery runs, the operation executes a second time, and its result is returned while an already-healthy database is reported as `reused`
#### Scenario: Corruption classifier distinguishes corruption from FTS errors
- **WHEN** errors mention `database disk image is malformed`, `file is not a database`, `SQLITE_CORRUPT`, or `SQLITE_NOTADB` versus `fts5: syntax error` or `fts5: unterminated string`
- **THEN** corruption is detected for recovery while only genuine FTS5 errors are classified as degradable search failures
#### Scenario: Failed recoveries open a circuit
- **WHEN** recovery fails once with a circuit limit of 1 in a 60000 ms window (defaults are limit 3 in a 300000 ms window)
- **THEN** `sessions.db.recovery-state.json` records one failure timestamp and the next recovery attempt throws `SQLite recovery circuit is open for <path>: too many failed recovery attempts within <ms>ms` without running recovery again
- **AND** a failed post-recovery open is counted before clearing the circuit, while successful recoveries do not count toward the limit and legacy `{attempts}` state is ignored
#### Scenario: Recovery artifacts and retention are bounded
- **WHEN** five corrupt backups, an abandoned `sessions.db.rebuild-*` file, or cleanup/circuit-state removal failures exist
- **THEN** at most 3 backup sets remain by default, abandoned rebuild files are removed, and a verified recovery stays successful even when best-effort cleanup throws
#### Scenario: Recovery lock wait and stale takeover
- **WHEN** another process holds `recovery:<canonical db path>` in `<memoryDir>/.pi-hermes-locks.sqlite` or a stale dead-owner lock exists
- **THEN** a waiter waits up to 5000 ms (polling every 50 ms, default stale threshold 300000 ms) and either reuses the healthy result or times out with `SQLite recovery already in progress for <path>; timed out after <ms>ms`
- **AND** a stale lock past the stale threshold is taken over and recovery succeeds
#### Scenario: Lease theft aborts destructive rename
- **WHEN** the recovery lease is stolen immediately before moving corrupt files to backup
- **THEN** the operation throws `SQLite recovery lease lost for <path>; another process took over` and the destructive move does not proceed
#### Scenario: Symlinked database aliases share recovery
- **WHEN** the database path is accessed through a directory or file symlink or a dangling absolute symlink
- **THEN** canonical identity serializes recovery across aliases, the symlink remains, and the target database is repaired and usable with preserved rows

### Requirement: Synced mutations stay in their project scope
SQLite mirror replacement, substring removal, and exact removal triggered by a Markdown edit SHALL affect only rows in the requested target and project scope, where a null project means global; rows in other project scopes SHALL remain untouched.

#### Scenario: Global and project-scoped edits do not cross scopes
- **WHEN** global and project-scoped memory rows share matching text and a global replace, exact removal, or substring removal runs, or a project-scoped replace or removal runs
- **THEN** only rows in the requested target and project scope change or are deleted, and rows in other scopes remain unchanged

### Requirement: Deferred startup integrity scan runs off the event loop
After a file-backed database opens with `quickCheckOnOpen` enabled, its deferred startup `quick_check` SHALL run on a separate worker using a read-only connection while the main event loop stays responsive. Opening SHALL return before the scan completes, and detected corruption SHALL use existing recovery so recovery records and next-open behavior stay unchanged.

#### Scenario: Startup scan leaves the main event loop free
- **WHEN** a file-backed database opens with the startup scan enabled and a large scan is pending
- **THEN** opening returns before the scan finishes, a scheduled main-thread timer runs before the scan completes, and the scan records its integrity outcome

#### Scenario: Detected startup corruption still recovers
- **WHEN** the deferred startup scan finds corruption for the current open generation
- **THEN** existing recovery quarantines and rebuilds or recreates the database, records the last recovery, and the next open starts a fresh scan

#### Scenario: Disabled startup scan starts no worker
- **WHEN** `quickCheckOnOpen` is false before the database opens
- **THEN** no scan worker starts, no recovery is recorded, and reads and writes still work

#### Scenario: Unavailable worker falls back without losing recovery
- **WHEN** the scan worker cannot start or exits before reporting for the current open generation
- **THEN** the deferred main-thread scan still runs and detects corruption through the same recovery path

#### Scenario: Read-only scan opens a WAL database without SHM
- **WHEN** a WAL database with committed frames is opened read-only by the scan worker while its SHM sidecar is absent and the directory is writable
- **THEN** the scan opens the database, passes `quick_check`, and does not require a write connection

### Requirement: Startup scans cannot outlive their database generation
Each database open SHALL carry a generation. Closing, reopening, or recovering SHALL invalidate earlier generations so a pending scan result from an older generation is discarded before any recovery, cannot quarantine or modify a newer database, and cannot act after close.

#### Scenario: Stale scan result cannot recover a reopened database
- **WHEN** a scan is pending, the database closes and reopens, and the earlier scan then reports corruption
- **THEN** the earlier result is ignored, the reopened database remains untouched, and only the current generation can record recovery

#### Scenario: Close terminates an active or scheduled scan
- **WHEN** close runs while a startup scan is scheduled or running
- **THEN** the scheduled scan is cancelled or its worker is terminated, the startup-wait promise settles, and no scan work remains for that generation

#### Scenario: Recovery waits for the scan connection to close
- **WHEN** the current startup scan reports corruption
- **THEN** its read-only connection closes before recovery starts and destructive file moves never race an open scan handle

### Requirement: Startup scan contention is deferred, not recovered
Busy or locked SQLite startup-scan results SHALL use a bounded deferred retry and SHALL not trigger corruption recovery, quarantine, or synchronous fallback. When retries are exhausted, the scan SHALL settle without recording recovery while operation-time recovery remains enabled.

#### Scenario: Busy scan defers without recovery or fallback
- **WHEN** a worker scan reports `SQLITE_BUSY` or `SQLITE_LOCKED` for the current generation and a later retry succeeds
- **THEN** no recovery is recorded, no synchronous fallback scan runs, and the scan settles after the deferred retry

#### Scenario: Exhausted busy deferral leaves recovery to operations
- **WHEN** every bounded retry still reports lock contention
- **THEN** the scan settles without quarantining the database or recording recovery, and later operations still use normal corruption recovery

### Requirement: Startup scan timing and content privacy
The startup scan SHALL use only the existing `PI_TIMING` switch and the `database.quick-check` label, recording one duration on the main process per scan including any recovery it triggers. Worker messages SHALL carry only integrity status and failure summaries, never rows, memory text, session text, or query results.

#### Scenario: Timing label is emitted once on the main process
- **WHEN** `PI_TIMING` timing is enabled and a startup scan completes cleanly or triggers recovery
- **THEN** exactly one `database.quick-check` duration line is emitted

#### Scenario: Worker messages exclude stored content
- **WHEN** a worker scan reports a failure on a database containing distinctive memory and session text
- **THEN** the reported failure and timing output contain no stored memory or session content and only integrity status or failure summary crosses the boundary

### Requirement: SQLite busy classification and scoped busy timeout
SQLite busy classification SHALL treat `SQLITE_BUSY` and `SQLITE_LOCKED` result codes, Node SQLite extended codes, and database is locked or table is locked messages as busy while excluding corruption and closed-database errors. Startup scans SHALL reuse this classification. A synchronous operation SHALL be able to run under a temporary `busy_timeout` that restores the previous value in a finally path, without restoring it onto a closed or replaced handle and without changing the default.

#### Scenario: Busy codes and messages classify as busy
- **WHEN** errors carry `SQLITE_BUSY` or `SQLITE_LOCKED` primary or extended codes, or database is locked or table is locked messages
- **THEN** busy classification is true, while corruption, non-database, and closed-database errors are not busy

#### Scenario: Scoped busy timeout restores the previous connection value
- **WHEN** a synchronous operation runs with a temporary busy timeout and succeeds or throws
- **THEN** the connection's prior busy timeout is restored on the same open handle and the default remains unchanged

#### Scenario: Scoped busy timeout skips restoration on a replaced or closed handle
- **WHEN** the operation closes or replaces the database handle before returning or throwing
- **THEN** restoration does not run against the closed or replacement handle and the replacement's connection state stays unchanged

### Requirement: Only confirmed corruption triggers recovery
Startup scans, fallback scans, and recovery health probes SHALL trigger destructive recovery only for confirmed SQLite corruption. Persistent non-corruption failures such as I/O errors SHALL settle or propagate without quarantining the database, recording a recovery, or writing recovery circuit state.

#### Scenario: Non-corruption fallback error leaves database untouched
- **WHEN** the scan worker fails and the deferred fallback scan reports a non-corruption I/O error
- **THEN** no recovery runs, no recovery state or quarantine files are created, and the database remains readable

#### Scenario: Health probe I/O error does not quarantine
- **WHEN** the recovery health probe reports a non-corruption I/O error
- **THEN** the error propagates without quarantining the database, recording a recovery, or writing recovery state

### Requirement: Close with an active scan worker does not block
Closing while a startup scan worker is active SHALL synchronously detach that scan, terminate the worker without blocking on its database lock, and skip the explicit WAL truncation checkpoint for that close. An immediate reopen SHALL schedule a fresh scan for its own generation, and a close without an active scan worker SHALL still truncate the WAL.

#### Scenario: Close skips checkpoint and returns promptly with active worker
- **WHEN** close runs while a startup scan worker is active
- **THEN** the cancelled scan is detached synchronously, the worker is terminated without a checkpoint wait, and close returns promptly

#### Scenario: Immediate reopen schedules a fresh scan
- **WHEN** a caller closes while a scan worker is active and immediately calls getDb again
- **THEN** the reopened generation starts its own scan independently of the terminating old worker

#### Scenario: Normal close without active worker still truncates WAL
- **WHEN** close runs with no active scan worker
- **THEN** the explicit WAL truncation checkpoint still runs as before

### Requirement: Retryable typed Markdown sync failures
Markdown synchronization SHALL reconcile each file and scope independently, retry a failed read or reconciliation at most once, and record an unrecovered failure with `scope`, `target`, `project`, `file`, `code`, `retryable`, `attempts`, and `message`. A failed scope SHALL keep prior SQLite rows and fingerprint, other scopes SHALL continue, and a later sync SHALL retry the failed scope without duplicates or manual cleanup.

#### Scenario: Transient scope failure recovers within one retry
- **WHEN** a scope's first read or reconciliation fails once and its second attempt succeeds
- **THEN** the sync records no failure for that scope, reports the successful import, and writes its fingerprint

#### Scenario: Persistent scope failure stops after one retry and a later sync repairs it
- **WHEN** a scope's read or reconciliation fails on both attempts while another scope succeeds
- **THEN** the result contains one failure with retryable true and attempts 2, the failed scope keeps its prior rows and fingerprint, the other scope imports, and a later sync with the failure removed imports the failed scope once without duplicates

#### Scenario: Unreadable scope does not abort other scopes
- **WHEN** one Markdown memory path cannot be read and another project scope is valid
- **THEN** the readable scope is reconciled, the unreadable scope records a retryable read failure, and replacing the path and rerunning sync imports it

#### Scenario: Lock failure is reported once as retryable
- **WHEN** acquiring a scope's Markdown mutation lock fails
- **THEN** the scope records one retryable failure with attempts 1 without a second lock wait, other scopes continue, and the existing warning text is preserved

### Requirement: Startup sync failure propagates for retry
When startup migration-and-sync encounters any scope failure, it SHALL reject with a typed retryable error carrying the failures after migration succeeds, so lazy initialization retries later; scopes that succeeded SHALL remain committed and eager startup SHALL still keep the failure non-fatal.

#### Scenario: Startup sync failure rejects for lazy retry
- **WHEN** startup synchronization has a failed scope
- **THEN** the startup call rejects with `Markdown sync failed: `, `retryable: true` and the typed failures, and a later retry after the file is readable succeeds

### Requirement: Verified publication receipts
A mutation SHALL report success only when a post-publish disk read verifies that every planned entry identity change survived and any unrelated external edits remain present; the receipt's usage, counts, evictions, and the mutation observer SHALL use that same read. A planned change that vanished SHALL NOT be acknowledged, and a verified state over an enforced limit SHALL fail without publishing again.

#### Scenario: Unrelated external edit after publish survives
- **WHEN** an external edit lands after publish and keeps the planned add, replace, or removal
- **THEN** the mutation succeeds with receipt count and usage from the final read, the observer receives those same entries once, and the external edit is retained without another publish

#### Scenario: Vanished planned change is not acknowledged
- **WHEN** an external write overwrites the published add or replacement before verification on every attempt
- **THEN** the result fails with the repeated-change error and never reports success, and entries and observer match final disk

#### Scenario: Verified over-limit state is rejected
- **WHEN** an unrelated external edit pushes the verified file over an enforced limit while the planned change survives
- **THEN** the mutation fails with `Memory is at <current>/<limit> chars after an external change; this update was not acknowledged.` without another publish, and entries and observer match disk

### Requirement: Verified duplicate acknowledgements
A duplicate no-op acknowledgement SHALL verify through the same final disk read used for its observer that the fingerprint used for duplicate planning still matches; if an external write changes the file first, the mutation SHALL retry planning against the new disk state and publish the entry when it is no longer a duplicate.

#### Scenario: Changed file invalidates duplicate acknowledgement
- **WHEN** a duplicate add plans against a file that changes before the final read
- **THEN** the mutation retries, publishes the entry against the new disk state, reports `Entry added.`, and the observer matches the final entries

### Requirement: Attempt-isolated bounded conflict retries
Each mutation attempt SHALL derive its plan from one disk snapshot and publish against that snapshot's fingerprint, isolated from reloads. After a conflict the store SHALL re-read disk and re-derive the operation, retrying at most twice and stopping on cancellation or a plan that no longer applies; exhaustion SHALL keep the existing repeated-change error and reconcile final entries. Cancellation after a conflict SHALL reconcile entries and observer from final disk state.

#### Scenario: In-flight plan is isolated from reload
- **WHEN** the store reloads from disk after an add plan is built but before publish
- **THEN** the planned add still publishes, the receipt reflects verified disk, and `entry_count` includes both entries

#### Scenario: Retry replans from current disk truth
- **WHEN** an external editor adds or removes entries before a conflict retry
- **THEN** the retry plans against the new disk state, preserves the external edit alongside the mutation, and performs at most three publish attempts

#### Scenario: Exhausted conflict attempts are bounded
- **WHEN** every verification read mismatches as the same external edit recurs
- **THEN** exactly three attempts run, the result fails with `Memory file changed repeatedly during this update. No external changes were overwritten. If you edited the file manually, re-run the memory tool or /memory-sync-markdown after the file is stable.`, and entries and observer match final disk

#### Scenario: Cancellation stops retry and reconciles
- **WHEN** the caller aborts after a conflict
- **THEN** the result fails with `Memory mutation cancelled.`, no further publish occurs, and entries and observer reconcile to final disk entries with no optimistic residue

#### Scenario: Retry plan invalidated by external edit fails
- **WHEN** an external edit removes the target or fills the limit before a retry
- **THEN** the retry returns that plan's existing no-match, duplicate, or capacity error and does not publish stale entries

### Requirement: Entry identity from decoded text and scope metadata
Entry identity SHALL be decoded text plus optional `project64` scope, ignoring `created` and `last` values and metadata-comment spacing; legacy entries without metadata SHALL use trimmed text with no scope. Receipt verification and artifact comparison SHALL use this identity only, never raw bytes or artifact filename timestamps.

#### Scenario: Metadata-only external rewrite keeps identity
- **WHEN** an external editor changes only `created` or `last` metadata of an entry after publish
- **THEN** the mutation succeeds without another publish, its entry identity is unchanged, and no missing entry is reported

#### Scenario: Text or scope change is a different identity
- **WHEN** an external editor changes an entry's text or `project64` scope after acknowledgement
- **THEN** the old identity is treated as absent from the live entries and the new identity is not treated as acknowledged until a later successful write

#### Scenario: Legacy entries use trimmed text and no scope
- **WHEN** an artifact and the live file contain the same metadata-free entry with surrounding whitespace
- **THEN** both have the same identity and the artifact is not treated as absent-bearing for that entry

#### Scenario: Artifact filename timestamps are not identity
- **WHEN** two artifacts have identical content but filename timestamps skewed ahead or behind their mtimes
- **THEN** comparison uses entry identity and retention uses mtime only for ordering, not identity

### Requirement: Conservative absent-entry artifact retention
Before retention unlinks a retired or conflict artifact, the store SHALL compare its entries by identity with live target entries. Within existing age, count, and byte limits, artifacts containing absent entries SHALL be preferred over present-only artifacts of the same category; hard age limits SHALL still apply, entries SHALL never be restored to the live file, and retention SHALL report retained and dropped absent-entry artifact counts.

#### Scenario: Absent-entry artifact preferred over present-only artifact
- **WHEN** 32 present-only retired artifacts fill the count budget and an older retired artifact contains an entry absent from the live file
- **THEN** retention keeps the absent-entry artifact, unlinks one present-only artifact, keeps the count and byte caps, and reports one retained and zero dropped absent-entry artifacts

#### Scenario: Hard age limit still removes absent-entry artifact
- **WHEN** a retired or conflict artifact older than 30 days contains an entry absent from the live file
- **THEN** retention unlinks it, reports it as dropped, and keeps the existing age guarantee

#### Scenario: Byte budget preference keeps caps
- **WHEN** large retired artifacts exceed 64 MiB and an older absent-entry artifact fits only by replacing one present-only artifact
- **THEN** retained bytes stay at or below 64 MiB, the absent-entry artifact remains, and counts report the preference

#### Scenario: Live file is never resurrected or rewritten
- **WHEN** an absent-entry artifact is retained by write-time pruning or maintenance sweep
- **THEN** live target bytes are unchanged, no entry is added, and no new sidecar or journal file is created

#### Scenario: Deliberate removals cannot be distinguished (known limitation)
- **WHEN** `memory_remove` or eviction removes an entry and an older artifact still contains it
- **THEN** retention treats that entry as absent and may favor the artifact, and reported counts include deliberate removals without identifying them

#### Scenario: No live file keeps existing pruning
- **WHEN** a dormant store has no live target file and excess artifacts
- **THEN** existing count, byte, and age retention applies, no memory file is created, and no journal is created

### Requirement: Typed failure outcomes
Expected mutation failures SHALL remain `success: false` values with existing error text plus an additive `error_code` of `write_conflict`, `cap_exceeded`, or `cancelled`; internal conflict control flow SHALL be distinguishable without message matching. Recovery maintenance SHALL keep `failedStores` and add typed failure records containing a path and an error code (lock, read, prune, or maintenance failures) and additive absent-entry counts without entry content.

#### Scenario: Conflict, capacity, and cancellation carry codes
- **WHEN** retries exhaust, an enforced cap rejects a plan or verified state, or a mutation is cancelled
- **THEN** results carry `write_conflict`, `cap_exceeded`, or `cancelled` respectively with `success: false` and existing error text

#### Scenario: Maintenance failures are typed and isolated
- **WHEN** a store sweep fails on lock, read, or prune work
- **THEN** `failedStores` contains that directory, `failures` contains `{path, code}` for it, `storesMaintained` excludes it, and other stores still succeed

#### Scenario: Maintenance pruning failures propagate
- **WHEN** directory enumeration, artifact inspection, retirement, or removal fails during a sweep
- **THEN** the store is reported in `failedStores` with code `prune_failed`, `storesMaintained` excludes it, and the failure is not swallowed

#### Scenario: Maintenance counts omit entry content
- **WHEN** retention retains or drops absent-entry artifacts during a sweep
- **THEN** the result reports retained and dropped counts and typed failures only, with no entry text

### Requirement: Performance, lazy startup, and content-safe timing
Publication and maintenance SHALL add no runtime dependency, no journal, and no I/O at module import, store construction, lazy startup, or prompt rendering. Artifact contents SHALL be read only when retention would unlink or swap a candidate, bounded by existing retention byte limits, with no extra write on successful mutations. Timing output SHALL use existing `PI_TIMING` lifecycle timing with labels, counts, and durations only—never entry text.

#### Scenario: Lazy startup and successful mutation add no sidecar
- **WHEN** lazy startup and a successful mutation run
- **THEN** no memory file, database, journal, or new sidecar is read or written on startup, and a successful mutation creates no extra file beyond existing recovery artifacts

#### Scenario: Artifact bytes are read only for retention decisions
- **WHEN** artifacts are within age, count, and byte limits and a mutation succeeds
- **THEN** retention does not read artifact contents, and content reads occur only for candidates being unlinked or swapped, skipping entries above the existing 64 MiB cap

#### Scenario: Timing output carries no content
- **WHEN** `PI_TIMING=1` runs a conflict and an absent-entry retention sweep with a unique entry marker
- **THEN** any timing lines match `[pi-hermes-memory timing] <label>: <ms>ms`, and logs, results, and failure records contain no marker text

### Requirement: SQLite sync level
Opening `sessions.db` or a lock database for normal reads and writes SHALL explicitly set the connection's `synchronous` level to NORMAL (1) when write-ahead logging is active, with the same result on Node and Bun. A connection whose storage cannot use write-ahead logging SHALL stay at FULL (2).

#### Scenario: Session database uses NORMAL
- **WHEN** `sessions.db` is open for normal use
- **THEN** `journal_mode` is `wal` and `synchronous` is 1 on that connection

#### Scenario: Lock database uses NORMAL
- **WHEN** a process takes a lease in a lock database
- **THEN** `journal_mode` is `wal` and `synchronous` is 1 on the connection that holds the lease

#### Scenario: Sync level is restored after corruption recovery
- **WHEN** corruption recovery rebuilds `sessions.db` and the database is opened again
- **THEN** `synchronous` is 1 on the new connection

#### Scenario: Storage without write-ahead logging stays at FULL
- **WHEN** a request for write-ahead logging leaves the connection in another journal mode
- **THEN** the connection does not lower its sync level to NORMAL

### Requirement: SQLite commit durability
A committed SQLite write SHALL survive a crash of the Pi process. After a power cut or operating system crash, the most recent commits MAY be missing. The database SHALL then open at the state of an earlier commit, without a partial transaction or corruption, provided the storage honors flush requests.

#### Scenario: Killed process loses no commit
- **WHEN** a process commits a write and is killed before it closes the database
- **THEN** the next open finds the committed write

#### Scenario: Lost log tail rolls back to an earlier commit
- **WHEN** the end of the write-ahead log is missing at the next open
- **THEN** the database contains every commit up to one point and none after it, and `quick_check` returns `ok`

### Requirement: Memory mirror recovery after lost commits
When SQLite has lost commits that the Markdown files already reflect, startup sync SHALL make the mirror match Markdown for the global files and the current project. Another project SHALL be repaired when Pi next starts in it, when a memory tool next writes to it, or when `/memory-sync-markdown` runs.

#### Scenario: Lost additions and deletions are repaired
- **WHEN** Markdown contains an added memory and omits a deleted one, SQLite has lost both changes, and startup sync covers their scope
- **THEN** search finds the added memory and does not find the deleted one

#### Scenario: Another project stays outdated until its next repair (known limitation)
- **WHEN** SQLite has lost an addition and a deletion in one project and Pi starts in a different project
- **THEN** search can miss the added memory and return the deleted one until Pi starts in that project, a memory tool writes to it, or `/memory-sync-markdown` runs

#### Scenario: Lost recall counts are not rebuilt (known limitation)
- **WHEN** SQLite has lost recent updates to `hit_count` and `last_hit_at`
- **THEN** startup sync leaves the older values in place

### Requirement: Session history recovery after lost commits
When SQLite has lost commits for indexed sessions, the next incremental history import SHALL index those sessions again from their JSONL files, subject to the configured retention and exclusions.

#### Scenario: Lost session import is repeated
- **WHEN** SQLite has lost the commit that indexed a session and its JSONL file still exists
- **THEN** the next incremental import indexes the session again and its messages are searchable
