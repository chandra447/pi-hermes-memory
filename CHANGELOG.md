# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Interactive `memory_patch(target, old_text, new_text)` edits one unique fragment without resending the rest of the entry. It preserves creation date and scope and stops on conflicting edits ([#314](https://github.com/chandra447/pi-hermes-memory/issues/314)).

### Fixed
- The startup integrity scan worker no longer prints Node's `ExperimentalWarning: SQLite is an experimental feature and might change at any time` to the terminal on every start. The worker thread has its own warning emitter, so the main-thread suppression did not cover its SQLite driver load; the worker now drops exactly that warning while loading the driver, leaving every other warning and the scan result unchanged.

## [0.15.0] - 2026-12-29

### Changed
- Session history indexing writes to disk far less often, so importing many sessions is faster on slow disks, most noticeably on Windows.
- Session imports and other database writes wait for the disk less often on Node, which makes importing many sessions faster, most noticeably on Windows. A crash of Pi loses no completed database write. A power cut or operating system crash can now drop recent database writes, back to the last time SQLite flushed them to disk. Pi repairs most of them at the next start; see [SQLite details](https://chandra447.github.io/pi-hermes-memory/storage/#sqlite-details).

### Fixed
- Background review, session flush, and correction prompts include at most 5,000 characters of each memory store, with a note saying how many entries were left out, instead of sending every store in full ([#264](https://github.com/chandra447/pi-hermes-memory/issues/264)). Stored memories and `memory_search` are unaffected.
- Background review, session flush, and correction capture no longer read raw tool output, so text from a deleted memory that a search or database query prints is not saved again as something the agent said ([#226](https://github.com/chandra447/pi-hermes-memory/issues/226)).
- Entries whose text contains a literal `<!-- created=... -->` comment keep their full text and correct dates in search instead of being cut off at the comment ([#364](https://github.com/chandra447/pi-hermes-memory/issues/364)). **After upgrading, run `/memory-sync-markdown` once** to repair entries that were already cut off; startup sync skips Markdown files that have not changed.
- Automatic consolidation works on hosts that cannot start a child process, such as standalone OMP: it runs in-process with the session's model instead of failing with `Unable to resolve a directly executable Pi CLI on Windows` ([#211](https://github.com/chandra447/pi-hermes-memory/issues/211)).

## [0.14.3] - 2026-12-28

### Added
- **Acknowledged writes leave a durable, content-free trail** ([#294](https://github.com/chandra447/pi-hermes-memory/issues/294)): a successful mutation appends one line per entry it added or removed to `<memoryDir>/.memory-ledger.jsonl`, holding an HMAC-SHA-256 of the entry identity under a per-store random key rather than its text. Failed and no-op mutations record nothing, and the file rotates to `.memory-ledger.1.jsonl` at 2 MiB.
- **`/memory-reconcile` reports entries that survive only in snapshots.** It classifies each snapshot-only entry as removed deliberately, unaccounted (acknowledged and never removed), or unknown, accepts extra archive paths to search for a recoverable copy, and never re-imports anything.

### Changed
- **Snapshot retention stops preferring reconciled removals** ([#294](https://github.com/chandra447/pi-hermes-memory/issues/294)): an artifact whose only absent entry the ledger recorded as removed no longer displaces a present-only artifact, so the absent-entry preference is spent on entries that were acknowledged and never removed.
- Memory entry ledger: a capacity eviction or an automatic consolidation drop is recorded as `evict` rather than `remove`, so the tool's own trimming no longer costs the recovery copy its absent-entry preference. Deliberate `remove` still means someone decided the entry goes.
- The ledger's `at` stamp is now the maximum of the ledger's own highest record time and the clock, so a backwards clock step cannot make a later record lose to an earlier one.
- Retention takes the store target from the caller instead of deriving it from the resolved path, so a symlinked `USER.md` is no longer compared under `memory`.

### Fixed
- A ledger append that is skipped or fails (blocked rotation, permissions, full disk) now writes `.memory-ledger.stale` naming the identities whose newest record did not land; their recorded removals stop counting until a later append for the identity lands, so a skipped revoke can no longer unlink a re-added entry's only snapshot.
- An unusable ledger key is reported as a mutation warning and in `/memory-reconcile` instead of silently disabling classification, and the key is never silently replaced.
- `readMemoryLedger` verifies both generations' identity around its two reads and retries once, then degrades to unknown rather than trusting a torn read.
- Automatic overflow consolidation commits shorter rewrites of multi-fact entries instead of rejecting every shortening proposal as unsafe, keeping a rewritten copy for each project scope. When a commit rejects proposed edits, the sweep note now includes the underlying commit reason.

## [0.14.2] - 2026-12-21

### Changed
- **Breaking:** The first lazy `session_search` no longer waits for history import. Results say when history is incomplete. Repeat the search after indexing finishes for full coverage.
- **Breaking:** Automatic policy-only overflow sweeps use resumable batches even when `consolidationChunking` is off. Concurrent sessions share the work instead of issuing duplicate consolidation requests.

### Added
- `/memory-maintenance` shows background progress. `pause` and `resume` affect automatic work in the current session only.

### Fixed
- An automatic consolidation sweep resumes at the first unreviewed entry after a commit, even when duplicate rows remain on disk. Previously the cursor could point past the end of the reviewed list.

## [0.14.1] - 2026-12-20

### Added
- **Configurable background-review timeout** (#320 by @kerfern): new `reviewCompletionTimeoutMs` setting (default `120000` ms, accepted integers `1000`–`600000`) bounds one background-review completion on both the in-process direct transport and the `pi -p` subprocess fallback. Out-of-range integers clamp to the nearest bound with one startup warning; non-integer or non-numeric values fall back to `120000` ms with one warning. The timeout still bounds one completion per transport rather than the whole review.

### Fixed
- Background review prompts now include existing failure memories for the active project and globally, bounded to 2,000 characters of whole most-recent entries, content-scanned and context-fenced (#354, based on #321 by @Yang-on-main).
- The extension loads on oh-my-pi 19, which no longer provides `@earendil-works/pi-tui`. The interactive skills manager and tool result views use local text, key, and input helpers, adapt to optional host render and size capabilities, and no longer declare a runtime or peer dependency on the removed package (#324, based on #325 by @abd1rahmane).

## [0.14.0] - 2026-12-20

### Added
- Contributors can run `npm test` on Windows, macOS and Linux. Each test file gets an isolated home directory. CI now tests upgrades on Windows and Linux (#345, based on #302 by @joshua-zyy).
- [OpenSpec contribution guide](https://github.com/chandra447/pi-hermes-memory/blob/v0.14.0/CONTRIBUTING.md) and a [design rationale for Effect](https://github.com/chandra447/pi-hermes-memory/blob/v0.14.0/docs/rfcs/0001-effect.md).
- `PI_TIMING=1` reports elapsed time and success or failure for memory writes, memory search and SQLite session search. Timing lines omit tool arguments and results.

### Changed
- Background reviews, consolidation and indexing use Effect for deadlines, cancellation and cleanup. No configuration changes are required.

### Fixed
- Memory writes check the published Markdown before reporting success. Concurrent edits trigger bounded retries (#294, based on #330 by @joshua-zyy).
- Writes reject an embedded `\n§\n` separator before it can split one memory into two entries on disk.
- Startup checks file-backed SQLite databases in a worker. Live session indexing limits time spent waiting for writers and processes session files incrementally (#254, #315, based on #228 by @Noir-Lime).
- Concurrent skill changes use shared locks. Interrupted migrations can retry without replacing an existing destination.
- A failed Markdown sync identifies the affected scope. Lazy initialization retries on the next request. Interrupted database moves check for conflicting files before restoring a generation.
- Shutdown cancels background overflow consolidation and leaves interrupted work eligible for the next session.
- The last session releases idle lock database connections on shutdown or reload (#335).
- Replacing, removing or evicting a global memory keeps matching project memories visible in search.

## [0.13.1] - 2026-12-19

### Added
- **`projectSkillsLocation`: keep project skills in the repository** ([#329](https://github.com/chandra447/pi-hermes-memory/pull/329)): set `"projectSkillsLocation": "repo"` (default `"home"`) and new project skills are written to `<worktreeTop>/.agents/skills/<slug>/SKILL.md`, where they can be committed and shared with the team. Pi discovers that folder natively; the home store stays readable as a second root. Reads and writes in the repo root follow Pi's project trust: while the project is untrusted its skills are hidden from `skill_manage` and `/memory-skills`, and creates, edits, deletes and moves there fail with an error that points to `/trust`. Writes stay inside the worktree (linked worktrees write their own tree; symlinks that leave the checkout are refused before anything is created).

### Fixed
- **Multi-term memory searches degrade to the literal fallback instead of returning nothing** ([#291](https://github.com/chandra447/pi-hermes-memory/issues/291)): the natural-language search path ended at `[]` whenever the implicit-AND and the OR-broadened FTS5 searches both missed, which is the normal case for a query built from terms below the trigram window (`权限 漏洞`) — the scoped literal fallback existed but was only reached when normalization left nothing to search. It now also ends the natural-language path, searching the terms the FTS query used (so stop words the FTS search dropped cannot match, or bump `hit_count`, on their own) with a bounded OR chain (32 terms, 256 characters each) so a whitespace-only phrase or an oversized query can neither match the whole store nor throw, and the same `target`/`project`/`category` scoping as the other search paths — including the virtual `target: 'project'` filter, which a literal column comparison had turned into no results at all.
- **Overflow consolidation now runs in the default `policy-only` mode** ([#284](https://github.com/chandra447/pi-hermes-memory/pull/284)): `policy-only` never enforces the cap, so a store that grew past its goal never triggered consolidation. A write that crosses the goal now opens an overflow episode (kept in a `.overflow-episodes.json` sidecar per store). At the next session start, once `overflowGraceMs` has passed, consolidation runs once for that episode, with a 30-minute cooldown. The write itself always lands and no LLM call happens on the write path; the result carries an advisory note instead of an error.
- **`/memory-pin` no longer runs a subcommand when the pin text starts with one** ([#333](https://github.com/chandra447/pi-hermes-memory/pull/333)): `/memory-pin clear the build cache` wiped every pin, and `/memory-pin remove 2 old backups` removed pin 2. `list` and `clear` now run only with no arguments and `remove` only with a single number; anything else is pinned as text.
- **Standing instructions that exactly fill the budget are injected** ([#333](https://github.com/chandra447/pi-hermes-memory/pull/333)): rendering charged one more separator than `add()` allowed, so a rule set that fit was cut at render time. A hand-edited first entry over the budget now shows the warning block instead of injecting nothing silently.
- **Pins starting with `#` are rejected instead of lost** ([#333](https://github.com/chandra447/pi-hermes-memory/pull/333)): they were saved, then dropped as comments on the next load.
- **Editing a hand-written skill no longer rewrites its frontmatter** ([#329](https://github.com/chandra447/pi-hermes-memory/pull/329)): `patch` and `update` re-serialized the whole frontmatter from the fields they model, dropping `license`, `allowed-tools`, nested `metadata`, and `disable-model-invocation`, and turning a folded `description: >-` into the literal string `">-"`. Both now rewrite only the keys they change and keep every other line byte-identical; block scalars are parsed, so the description value is the folded text, a plain scalar's indented continuation lines are replaced together with their key (instead of being orphaned into invalid YAML), a key whose value is already what was asked for keeps its original spelling, and the file's CRLF line endings are preserved. Files whose frontmatter cannot be parsed are refused instead of flattened. The `skill_manage` description now states that project skills are not necessarily private (repo mode writes into the repository), and `move()` no longer calls the single project root a "project write root" nor suggests a `rename` action the tool does not offer; a failed same-filesystem rename now removes the destination directory it had created, so the retry no longer fails with "already exists".

## [0.13.0] - 2026-12-12

### Added

- Opt in to user-message projection for named Pi custom types with `userMessageCustomTypes`, including live memory handling and session search.

### Changed
- **SQLite runs without the `better-sqlite3` native addon** ([#137](https://github.com/chandra447/pi-hermes-memory/issues/137)): the native addon had to match the ABI of the Node running Pi, so Homebrew upgrades, Electron hosts and `--ignore-scripts` installs broke every memory write (the markdown write lock lives in SQLite) until `npm rebuild` succeeded. The runtime uses `node:sqlite` when available and falls back to `bun:sqlite` otherwise. The shared `SqliteDriver` contract in `src/store/sqlite/types.ts` keeps both implementations consistent. The three per-module `bun:sqlite` shims and the rebuild loader (`sqlite-native.ts`) are gone; the fallback uses `VACUUM INTO` for backups because `bun:sqlite` has no online backup API. The contract covers plain-object rows, a 5 s default `busy_timeout`, `SQLITE_*` names in `error.code`, synchronous nested transactions, `pragma()`, `backup()` with progress, and the `readonly`/`fileMustExist`/`timeout` open options. `tests/store/sqlite/driver.test.ts` runs the contract against each driver available in the runtime. The package requires Node 22.19 or newer (`engines`), the version Pi itself requires.

## [0.12.0] - 2026-11-29

### Fixed
- **Operator queries with a hyphenated term no longer fail with `no such column`** ([#307](https://github.com/chandra447/pi-hermes-memory/issues/307)): `normalizeFts5Query` handed raw-operator queries to FTS5 untouched, and FTS5 reads `policy-only` as column `policy` minus `only`, so `alpha OR policy-only` died with `no such column: only`. That message contains neither `fts5` nor `unterminated string`, so `isFts5QueryError` did not recognize it, the #122 retry never ran, and the raw SQLite error surfaced to the tool instead of returning the matches. Barewords carrying an unquoted hyphen (`policy-only`, `develop-tdd`, `PA-14`, `2-5`) are now quoted before the query reaches FTS5, while the operators and every piece of syntax the caller wrote — already-quoted phrases, column filters, `NEAR(...)` groups, `*` and a leading hyphen — stay byte-identical. `session_search` shares the normalizer, so it no longer fails on the same shape either. `isFts5QueryError` deliberately still does not match `no such column`: once the hyphen is quoted, that message means a genuine missing column and must stay visible.

## [0.11.0] - 2026-11-11

### Added
- **`sessionIndexExclude`: skip whole directories when indexing sessions** ([#223](https://github.com/chandra447/pi-hermes-memory/pull/223)): new `sessionIndexExclude` setting (default `[]`, disabled). `~/.pi/agent/sessions/` is a shared namespace, so extensions such as pi-subagents' `subagent-artifacts/` legitimately keep JSONL there that is not a session. Non-session *files* are already skipped by content sniffing; this setting also skips entire first-level directories regardless of content, e.g. `"sessionIndexExclude": ["subagent-artifacts"]` — exact names or `*` globs (`["artifact-*"]`). The list applies to the startup backfill preflight, the deferred backfill, live indexing, and `/memory-index-sessions`. Entries must be plain first-level directory names: values that are blank after trimming, or that contain a path separator or a `..` segment, are dropped with a warning instead of being accepted as a config value that can never match a directory.

### Changed
- **Non-session JSONL artifacts are skipped silently instead of failing the backfill** ([#223](https://github.com/chandra447/pi-hermes-memory/pull/223)): session discovery treated every `.jsonl` under `~/.pi/agent/sessions/` as a session, so JSONL that extensions drop in the shared sessions root produced a `Failed to parse: <path>` error per file, a `N file errors` warning, and consumed the per-startup indexing budget (one reported install logged `41 file errors` on every launch). Files whose first line is not a `{"type":"session",…}` header are now detected with a bounded 4 KB first-line sniff and skipped: they are counted apart from real failures in the indexer result and in `/memory-index-sessions` output, and they no longer keep the deferred backfill preflight re-scheduling on every startup. Genuinely corrupt session files — and files whose header line runs past the sniff window — still surface as errors.

### Fixed
- **Live indexing no longer warns "Memory session has shut down" at session end** ([#313](https://github.com/chandra447/pi-hermes-memory/issues/313)): a `message_end`-scheduled live-index timer could fire after `session_shutdown` had already closed the database — either because the 5 s shutdown wait timed out on a large `sessions.db`, or because a `message_end` landed during teardown — and the tick warned as if the store had died mid-session. Live indexing is now closed as the first step of shutdown, so a later `message_end` queues nothing, and the intentional-close error is no longer reported; genuine live-index failures still warn. The guard is per session: a reloaded extension starts with a fresh open state.
- **BOM-prefixed session files are indexed instead of reported as parse failures** ([#223](https://github.com/chandra447/pi-hermes-memory/pull/223)): reading a session JSONL as UTF-8 keeps a byte-order mark (U+FEFF) as a leading character, so the raw header line failed `JSON.parse`, the session id was never read, and the file was reported as `Failed to parse: <path>` — a real session lost from search with only an error to show for it. A leading BOM is now stripped before parsing (for the full parse and for the 4 KB sniff, which stays a single positional read); files with or without a BOM index identically.


## [0.10.0] - 2026-11-03

### Added

- **`skillsEnabled`** (default `true`, [#287](https://github.com/chandra447/pi-hermes-memory/issues/287)): `false` turns off the extension's procedural skills for the agent. `skill_manage` is not registered, no skill directory is contributed to Pi or created at session start, and the built-in memory policies drop their skill guidance. Existing skill files stay on disk, and `/memory-skills` still manages them.

### Fixed

- **A fragment replace of a one-line, multi-sentence memory entry is now refused** ([#308](https://github.com/chandra447/pi-hermes-memory/pull/308)): the whole-entry replacement guard skipped one-line entries, so replacing one with just the changed sentence silently dropped the others. The guard now checks a one-line entry sentence by sentence (including CJK end punctuation) for both `replace()` and atomic plans.

- **The legacy SQLite migration no longer trades its write lock for a lost commit** ([#304](https://github.com/chandra447/pi-hermes-memory/issues/304)): the root migration held `BEGIN IMMEDIATE` open across the generation move, and Windows refuses to rename a file with an open handle — so the move failed with EBUSY on `sessions.db-wal` and the store never migrated. Where closing is mandatory the migration now closes first; where it is not (POSIX renames an open file) the lock stays held through the move, which is what keeps a concurrent writer out. Closing re-opens the window that lock was holding, so Windows additionally refuses to move a generation whose checkpointed WAL survived (another process still has it open) and revalidates the moved files against the staged snapshot, rolling back rather than publishing an older snapshot that a concurrent commit has overtaken. The Windows-skipped WAL and generation cases now assert the platform-appropriate outcome, and two new tests cover a write that lands during retirement and a cross-process holder of the legacy generation.

## [0.9.11] - 2026-10-22

### Changed

- **Opt-in chunked subprocess consolidation** (`consolidationChunking`, default `false`): stores above `consolidationChunkChars` (new, default `4000`) consolidate in bounded rounds — a head slice of entries per child run, reloading from disk between rounds, so a killed run resumes from partial progress instead of restarting. The rounds share one overall time budget (`consolidationTimeoutMs`, same worst case as the single call this replaces), the loop stops at the target's capacity goal (failure memory is a 2× tier and is no longer over-merged down to the slice size), a slice that cannot shrink is skipped rather than blocking later slices, A store that fits one prompt runs a single unscoped decisive round with the whole remaining store; a child exiting 0 without shrinking is reported as an honest partial instead of silent success, and an over-chunk store already within its capacity goal is a clean no-op. Partial runs report `partial: true` with the reason and are surfaced by the warning path, the store's add-retry error, and `/memory-consolidate`; disappearances outside a round's slice (rogue child deletions, legitimate cross-slice dedup, or concurrent writers — indistinguishable to the parent) are detected and reported rather than resurrected, because re-adding through the cap-enforcing add path cannot converge and resurrection ping-pongs across triggers. An over-chunk store already within its capacity goal is a clean no-op. Single-shot behavior below the threshold is unchanged.

### Added

- **Usage-hit tracking — the promotion gate for consolidation** (`usageHitTrackingEnabled` / `consolidationUsageSignals`, both default `true`): `memory_search` now records a per-entry recall counter (`hit_count`) and last-recall date (`last_hit_at`), giving consolidation the usage signal neither the write nor the read path could see before — the prompt's "entries older than 30 days without recent references" rule finally has data behind it. Recording is one batched counter update per search and is invisible to search results, ranking, and prompts. Consolidation (direct and subprocess transports, auto and manual) appends a "Usage Signals" section listing the presented entries' recall counts — both halves capped at 20 lines (tracked entries ranked by hits descending, remainders folded into summary lines), framed as tie-breakers: well-recalled entries are load-bearing (prefer keep/merge), never-recalled entries are weaker keep candidates. The section only appears once at least one presented entry has actually been recalled, so stores without tracking history keep byte-identical prompts. `/memory-insights` gains a usage section (top-recalled entries, tracked/total counts). Counters live on the memory row itself — they die with the entry, need no pruning, and survive the legacy schema rebuild and corruption-recovery copies.

- **One-time provider misconfiguration notice** ([#197](https://github.com/chandra447/pi-hermes-memory/issues/197)): when a review or consolidation completion comes back with an empty answer channel and the whole payload parked in the thinking channel, the extension logs a single warning per session naming the provider/model, explaining that a server-side thinking default is swallowing the answer and that the thinking-channel recovery is best-effort, and pointing the user to fix the provider (`Ask your Pi to fix this as well.`). Normal answers, redacted-only completions, and fully empty completions never trigger it.

- **Opt-in memory lifecycle timings**: `PI_TIMING=1` now reports startup synchronization and loading, backfill and live-index callbacks, shutdown flush/index/wait/close, and database open/integrity-check/checkpoint durations. Normal runs produce no timing output.

- **Opt-in SQLite session retention** ([#183](https://github.com/chandra447/pi-hermes-memory/issues/183)): new `sessionRetentionDays` setting (default `0`, disabled). When set to a positive value, sessions whose JSONL source file has not been updated within the window are pruned from SQLite at startup — rows only, the JSONL files themselves are never deleted — and both the deferred backfill and `/memory-index-sessions` skip files outside the window, so pruned sessions stay pruned instead of being re-indexed on every startup. With the default `0`, pruning is fully disabled and startup keeps the legacy count-only backfill preflight.


### Changed

- **Natural-language search now filters common stop words** ([#184](https://github.com/chandra447/pi-hermes-memory/pull/184)): session and memory searches drop function words (`the`, `is`, `what`, …) before FTS5 matching, improving precision for natural-language queries. Intent-bearing words (`can`, `need`, `off`, `like`, `get`, …) are deliberately kept. A query made up entirely of stop words no longer returns an empty result — it degrades to a scoped literal substring search over the original terms.
- **Startup markdown→SQLite reconcile is gated per scope** ([#227](https://github.com/chandra447/pi-hermes-memory/issues/227)): `session-start.persistence-sync` previously parsed every markdown file and re-upserted every entry into SQLite on every launch, measured at 2.1–7.2s on large stores. Each markdown scope now carries a fingerprint (`extension_metadata`, written in the same transaction as the reconcile), so an unchanged scope skips the per-entry SQL and an unchanged store's startup cost drops to a directory walk plus a few indexed reads per scope. The fingerprint binds markdown bytes and a row count, not the mirror's content, so mirror drift that preserves the count — a hand-edited row, or a search index that lost rows — now waits for a repair instead of being rewritten on every launch; `/memory-sync-markdown` is the forced full repair for both. New and deleted project dirs are still detected by the walk, and a corruption rebuild re-mirrors markdown exactly once.
- **Compact flush runs on one shared window** ([#225](https://github.com/chandra447/pi-hermes-memory/issues/225)): the pre-compaction flush previously handed its full 30-second timeout to the direct transport and then again to the subprocess fallback, so a failing direct call re-sent the same large prompt to the subprocess and could spend ~60s saving nothing, silently. The flush now owns a single wall-clock window — new `flushCompactTimeoutMs` setting (default `60000`, raised from the hardcoded `30000`); the direct transport runs first and the subprocess receives only the remaining time. Escape still cancels immediately, and the shutdown flush keeps its own shorter silent cap.
- **Skill discovery guidance now matches how Pi indexes skills** ([#244](https://github.com/chandra447/pi-hermes-memory/issues/244), [#249](https://github.com/chandra447/pi-hermes-memory/pull/249)): `skill_manage`'s parameter hints, tool description, one-shot example, and prompt guidelines had left the indexed `description` as a what-summary while the "when to use" text went into the body — where Pi never looks at discovery time, so a correct skill could silently never load. The guidance now states that `description` is the only indexed field, demonstrates trigger signals in the one-shot example, and keeps `when_to_use` for the expanded scenario and boundaries; the README section and example frontmatter teach the same rule. A behavioural canary (`tests/skill-discovery-contract.test.ts`) pins the index contract through Pi's public `loadSkills`/`formatSkillsForPrompt` API, so a change in how Pi indexes skills fails in CI instead of silently degrading discovery.


### Fixed

- **Direct transport now works with extension-registered providers**: review, flush, correction, and consolidation completions called pi-ai's global `completeSimple`, which only knows builtin api ids. A model whose provider comes from `pi.registerProvider()` (for example `kiro/*`) failed with `No API provider registered for api: kiro-api` and always fell back to the subprocess. The direct call now streams through `ctx.modelRegistry.streamSimple` when the host provides it, and keeps the global call as the fallback for older hosts.

- **Direct transport keeps the cause of a provider failure, and tells old hosts to upgrade**: Pi reports provider failures as an error message rather than a throw — HTTP errors from any provider, and setup failures (unknown or unconfigured provider) from hosts that stream through the model registry. The direct path only re-threw auth rejections, so every other error message fell through to the parser and settled as `parse_error` with no error text, hiding the cause in the "failed in both transports" warning. Any `stopReason: "error"` now settles as `provider_error` carrying Pi's `errorMessage`; auth rejections still take the rotation retry first. On a host without `ModelRegistry.streamSimple` (Pi before 0.86.0), `No API provider registered for api: …` now says the provider is registered by an extension and to upgrade Pi to 0.86.0 or later. Nothing about fallback changes: both reasons already fell back to the subprocess.

- **Background memory children can no longer edit the user's repo** ([#275](https://github.com/chandra447/pi-hermes-memory/issues/275)): the `pi -p --no-session` subprocess fallback shared by background review, session flush, correction save, and consolidation ran with pi's full default toolset inside the session's working directory and left no session journal — a weak `llmModelOverride` model could wander out of memory operations and edit project files with nothing to correlate the edits against (a "phantom editor"). Child argv now carries `--tools memory_add,memory_replace,memory_remove`, enforced by pi's tool registry (built-in and extension tools alike) at the single argv choke point both builders share, so the retry-without-overrides path is covered too. The child task prompts name only the three memory write tools. The review prompt names `skill_manage` once, to forbid it. Results return through the memory store, so no child flow loses capability. The child's working directory is unchanged: the memory tools bind the project store from it. Tool names live in one shared constant (`MEMORY_WRITE_TOOL_NAMES`) consumed by both tool registration and the child argv, because pi silently ignores unknown `--tools` names; a drift test pins registration to the allowlist so a rename cannot silently break children.

- **Memory children no longer receive the injected memory policy, and MCP tools stay out of them** ([#280](https://github.com/chandra447/pi-hermes-memory/pull/280)): children also load this extension, so the injected `<memory-policy>` block reached them too, naming `memory_search`, `session_search`, and `skill_manage`, all hidden by the child tool allowlist. A weak fallback model could attempt a tool that resolves to nothing. The watchdog now marks every memory child with `PI_HERMES_MEMORY_CHILD=1`, and `before_agent_start` skips the policy block for children in every policy style, while standing instructions still apply. The child argv also carries `--exclude-tools mcp__*`, because `--tools` keeps MCP tools unless an entry starts with `mcp__` and explicit `-e` sources can reload built-in MCP past `--no-extensions`. `--no-mcp` is unusable there, because pi versions before 1.0.4 exit on the unknown option. Legacy-inject mode is unchanged.

- **Direct review works for providers with ambient credentials**: Pi resolves `amazon-bedrock` with an AWS profile or SSO session to request auth with no API key and no credential header, because the AWS SDK signs the request itself. The direct transport treated that as `no_auth`, so every review, flush, correction save, and consolidation fell back to the `pi -p` subprocess. The auth check now also accepts a provider that Pi reports as configured (`modelRegistry.hasConfiguredAuth`), the same check Pi runs before a prompt. OAuth providers that resolve to no credentials still report `no_auth`.

- **Background memory jobs work on OpenCode** ([#250](https://github.com/chandra447/pi-hermes-memory/issues/250), reported by [@fallleave001](https://github.com/fallleave001)): the direct transport calls `completeSimple` itself, so it bypassed the session plumbing Pi applies to its own completions, and the OpenCode gateway rejected every review, flush, and correction-save completion with `400 missing_session_id` before the model was reached — losing the memory write, then spending an extra `pi -p` spawn on the fallback. The transport now sends `x-opencode-session` with the real Pi session id from `ctx.sessionManager.getSessionId()`, scoped per model to the `opencode` and `opencode-go` providers and to the `opencode.ai` host, alongside the `x-opencode-client` header Pi sends. Other providers are untouched, an operator-configured session header is never overwritten, and a missing session id degrades to the previous behaviour rather than throwing.

- **FTS5 index errors during markdown sync are surfaced instead of hidden** ([#184](https://github.com/chandra447/pi-hermes-memory/pull/184)): when the FTS5 search index is broken, memory writes still succeed in Markdown, but the tool result and `/memory-sync-markdown` now report the degraded search state together with the repair command instead of showing a silent zero-count success. Genuine database corruption is unaffected by the fallback and now recovers through the markdown sync path too: reconciliation runs inside `DatabaseManager.withCorruptionRecovery()`, so a corrupt `sessions.db` is quarantined, rebuilt, and the sync retried instead of failing every memory write.
- **A failed compact flush is now visible** ([#225](https://github.com/chandra447/pi-hermes-memory/issues/225)): when the flush cannot save before compaction — budget spent, child process killed by its watchdog, or a child error — the TUI shows one warning naming `flushCompactTimeoutMs` instead of failing silently. The watchdog-killed child path was invisible before. Setting `flushCompactTimeoutMs` to `0` or lower now skips the flush silently (an explicit disable, not a failure), and non-finite values fall back to the default.
- **Rapid Markdown memory writes now reuse a recent recovery snapshot** ([#214](https://github.com/chandra447/pi-hermes-memory/issues/214)): successive overwrites within one hour publish atomically without creating another `.recovery-*` sidecar, while slower writes still take a fresh snapshot for crash recovery.
- **Policy-only memory writes bypass the Markdown character cap** ([#218](https://github.com/chandra447/pi-hermes-memory/issues/218)): SQLite is the query authority in policy-only mode, so adds, replacements, and atomic mutation plans can exceed the Markdown export limit without triggering automatic consolidation. Legacy-inject mode keeps its existing caps, grace windows, auto-consolidation, failure limits, and FIFO eviction.

- **Policy-only memory usage is reported as a count, not a percentage** ([#248](https://github.com/chandra447/pi-hermes-memory/issues/248), [#252](https://github.com/chandra447/pi-hermes-memory/pull/252), [#258](https://github.com/chandra447/pi-hermes-memory/pull/258)): policy-only mode intentionally does not apply the Markdown character cap, so a capacity percentage named a ceiling nothing was holding the store to — and, clamped at 100%, it read `100% — <count>/<limit> chars` on every write of an over-cap store. The write tool result and the rendered `MEMORY`, `USER PROFILE`, and `PROJECT MEMORY` headers now render `${current} chars` through one `usageLabel(current, limit)` helper gated on the same `capEnforced` predicate the write gates use, so the report and the gates cannot drift apart again; enforced modes keep the previous percentage strings byte-identical.

- **The memory policy no longer forces the rendered system prompt** ([#251](https://github.com/chandra447/pi-hermes-memory/issues/251)): `before_agent_start` returned a full `systemPrompt`, which Pi documents as replacing the complete prompt for the turn, so the structured sections were flattened into opaque text — a section-aware extension (`pi-doppelclaude` rewrites the named sections and refuses to send when its wording survives) or provider lost the sections it keys on, and its guard fired on every turn. The policy now appends through the structured prompt options, which Pi re-renders from on 0.86+; 0.80.6–0.85.x keep the previous replacement path, because there the session applies only a returned `systemPrompt` and never reads the options back.
- **Corruption rebuilds no longer carry markdown-scope fingerprints** ([#227](https://github.com/chandra447/pi-hermes-memory/issues/227)): the recovery copies coerce invalid values instead of dropping rows, so a copied fingerprint could agree with coerced rows while content drifted; a rebuilt database now re-mirrors markdown exactly once instead of trusting copied fingerprints.

- **SQLite open integrity scans can be disabled** ([#194](https://github.com/chandra447/pi-hermes-memory/issues/194)): set `quickCheckOnOpen` to `false` to skip the asynchronous startup `PRAGMA quick_check`; operation-time corruption recovery remains enabled.

- **Ephemeral review sessions are pruned on every platform** ([#266](https://github.com/chandra447/pi-hermes-memory/issues/266), reported by [@vicary](https://github.com/vicary)): the cleanup matched a hardcoded `/tmp/pi-hermes-prompt-` prefix, but that directory comes from `mkdtemp(join(os.tmpdir(), …))` — `%TEMP%` on Windows, `/var/folders/<xx>/<yy>/T` on macOS — so outside Linux it matched nothing at all, and its "exactly one message" condition additionally skipped every child session whose reply had been indexed. The marker is now matched separator-agnostically inside the attachment wrapper, and the signal is the prompt row itself: a `role = 'user'` message carrying that wrapper in a session with no `session_files` row. On a 1,506-session Windows index the prune removed 0 rows before and 52 after, leaving every file-backed session and all `session_files` rows untouched.

- **Multi-line memory entries no longer keep their metadata comment in the SQLite mirror** ([#282](https://github.com/chandra447/pi-hermes-memory/issues/282), reported by [@Arteiimis](https://github.com/Arteiimis)): `parseMetadataComment` was still missing the `s` (dotAll) flag that #179 added to the same regex in `MemoryStore.decodeEntry`, so on an entry whose body contains a newline the match failed and `parseMarkdownMemoryEntry` imported the entry verbatim — `content`, and the FTS index built over it, kept the raw ` <!-- created=…, last=… -->`. `failureProject()` read `project64` through the same function and saw `null`, so a multi-line project-scoped failure entry was reconciled into the global scope with `project = NULL` and could not be reached by project-filtered search. On a 128-row store, 6 rows carried the comment — exactly the 6 entries whose body contains a newline — while the other 122 were stripped correctly.

- **Large memory scopes no longer block live indexing** ([#292](https://github.com/chandra447/pi-hermes-memory/issues/292)): the Markdown→SQLite reconcile scanned the whole `target` or `category` slice for each entry, so `memory_add` could hold the write lock past `busy_timeout` and other Pi processes logged `database is locked`. A `(target, project, category, content)` index now makes each lookup an index seek.

### Fixed

- **`memory_search` accepts `target: "project"`** ([#212](https://github.com/chandra447/pi-hermes-memory/issues/212)): the tool schema only declared `memory`/`user`/`failure` as `target` filter values, while `memory_add` writes with `target: "project"` and search results label those very entries `[target=project]` (the value `memory_replace` / `memory_remove` then require) — so filtering by the mutation target shown in the results failed schema validation ("Validation failed for tool") before the handler ever ran, and the only workaround (`project: "<name>"`) required knowing the project name up front. `target: "project"` now passes validation and resolves to `target = 'memory' AND project IS NOT NULL`, exactly the entries whose displayed mutation target is `project`; project-attributed failures remain labeled `[target=failure]` and are not matched. The injected memory-policy guidance now lists the fourth accepted value.

- **Clean process exit on Node 24+** ([#193](https://github.com/chandra447/pi-hermes-memory/issues/193), reported by [@vanneswong](https://github.com/vanneswong)): `better-sqlite3` 12.x inherits Node's raw `node::ObjectWrap`, whose destructor calls `RemoveEnvironmentCleanupHook` after Node has torn down its Environment — so on Node 24 (observed on Linux aarch64) Pi could abort with SIGABRT and a non-zero exit code at every shutdown, after all work completed. The dependency moves to `better-sqlite3@^13.0.3`, the first N-API/node-addon-api release, which removes that crash path. The public API this extension uses is unchanged; the declared engines (`>=22`) cover every Pi-supported runtime.

- **Snapshot retention converges for dormant memory stores** ([#202](https://github.com/chandra447/pi-hermes-memory/issues/202)): retention caps for `.recovery-*` / `.retired-*` sidecar files only ran inside `saveToDisk()`, so a project store that stopped being written kept its snapshots past the count, age, and byte limits forever (one reported store held 171 recovery snapshots against a cap of 32). Each `session_start` now sweeps the global store and every discovered project store with the identical per-file policy under the same mutation lock; enumeration skips symlinks, hidden directories, and nested paths.

- **Reload no longer waits for an unnecessary LLM memory flush**: Pi preserves the current session during `/reload`, but the shutdown handler ignored `event.reason` and awaited direct completion plus possible subprocess fallback after six user turns. Reload now skips both transports; quit and session-replacement reasons keep the existing flush policy.

- **`memory_search` ranks by relevance instead of recency** ([#118](https://github.com/chandra447/pi-hermes-memory/pull/118)): FTS5 matches were ordered by `last_referenced DESC` alone, so a long note that mentions a query term once outranked a short memory that is entirely about it, purely because it had been touched more recently. The match now joins `memory_fts` and orders by `bm25(memory_fts)` ascending with `last_referenced DESC` as the tie-break, so the densest match wins and recency only decides between equally relevant rows. Result *sets* are unchanged; only their order is.

### Performance

- **The process-incarnation probe no longer runs at extension load** ([#245](https://github.com/chandra447/pi-hermes-memory/issues/245)): `AtomicLockCoordinator` probed its own incarnation at module scope, so merely importing the module — which happens on every Pi launch, before any hermes code runs — paid a `spawnSync` for a lock most sessions never take. On Windows that is `powershell.exe`, measured at **515ms of the 2108ms** `pi-hermes-memory` module import (`PI_TIMING=1`, six extensions loaded). The probe is now memoized and deferred to the first coordinator construction; `AtomicLockCoordinator.shared()` already builds the coordinator on first lock use and the session-start path takes no lock, so the same profile drops to **1466ms** with no change in locking behavior. Separately, the 500ms `timeout` means the probe always returns `null` where PowerShell takes longer than that to start, which this change does not address.

## [0.9.4] - 2026-08-08

### Added

- **Standing instructions: user-authored rules that are always in context** ([#121](https://github.com/chandra447/pi-hermes-memory/issues/121), designed with [@jagaliano](https://github.com/jagaliano)): in `policy-only` mode a persisted constraint only takes effect if the model chooses to call `memory_search` **before** the action the constraint would have prevented. For a prohibition that is exactly the moment the model has no reason to look, so the recall path is structurally unable to enforce prohibitions, independent of model quality. It works fine for preferences, where a wrong guess is cheap. `/memory-pin <rule>` writes to a new `~/.pi/agent/pi-hermes-memory/STANDING.md` that is injected into **every** session, in every memory mode, in its own `<standing-instructions>` block after the memory policy. Background review, consolidation and the correction detector all write through `MemoryStore` and never touch this file, so a model-generated memory has no path into the trusted block — provenance is a property of the storage rather than of a flag. Hard cap of 20 entries / 2000 characters, independent of `memoryCharLimit` and `userCharLimit`; a hand-edited file over the cap is truncated at injection and the omission is stated inside the block rather than dropped silently. Every pin goes through the same `scanContent()` scan as any memory write. `/memory-pin` also takes `list`, `remove <n>` and `clear`; `/memory-preview-context` shows the block and flags over-budget entries. Set `standingInstructionsEnabled: false` to drop the store and the command.

### Fixed

- **Consolidation lock contention no longer hard-fails memory writes** ([#144](https://github.com/chandra447/pi-hermes-memory/issues/144), reported by [@Frank-Opus](https://github.com/Frank-Opus)): while any session held a consolidation lock, **every** capacity-exceeding memory write in **every** session failed with `Consolidation already in progress ... Skipping duplicate subprocess`, for the full `staleMs` window. Three defects: the lock gave up on the first collision while `acquireMarkdownMutationLock` already polled with a deadline; `staleMs` was `timeoutMs + 30s` (210s) against a worst-case hold of `2 x timeoutMs` (360s), so a *healthy* consolidator could be robbed mid-run and two children could write the same store; and contention was reported as a failure. Acquisition now polls with a bounded 5s window, the holder heartbeats its lease every 10s (`AtomicLockCoordinator.renew()`, token-fenced) so `staleMs` drops to a fixed 45s — a wedged holder is reclaimed 4.5x faster while a slow-but-healthy one cannot lose its lease at all — and contention returns `deferred` with *"retry in a moment"* rather than a broken-consolidation error. After waiting out contention the target is re-read from disk, and if the session ahead already freed space the redundant LLM pass is skipped. Lock rows whose holder process is gone are now garbage-collected; previously a storage identity that never returned leaked its row forever.
- **Provider auth is resolved against fresh credentials on every direct call** ([#139](https://github.com/chandra447/pi-hermes-memory/issues/139), reported by [@avinashkanaujiya](https://github.com/avinashkanaujiya)): Pi's `AuthStorage` parses `auth.json` once in its constructor and only reloads it when an OAuth refresh fails, and `ExtensionRunner` hands every event the same `ModelRegistry` singleton — so an `api_key` credential was frozen for the process lifetime. A key rotated on disk mid-session (for example by `@lnilluv/pi-opencode-go-rotation` after a weekly limit) stayed invisible, and every direct memory completion kept presenting the revoked key while everything else in the user's setup had already picked up the new one. Credentials are now re-read before each direct completion, and a provider auth rejection mid-request triggers one retry with a refreshed key — but only when the key actually changed, so a genuine auth failure still falls through to the subprocess transport. A malformed `auth.json` degrades to the already-loaded credentials instead of taking the review path down. Known gap: `!command`-backed keys remain cached in the SDK's own `commandResultCache`, which an extension has no supported way to clear.
- **Documented git install commands actually work** ([#140](https://github.com/chandra447/pi-hermes-memory/pull/140), fixed by [@xz-dev](https://github.com/xz-dev)): `pi install git:github:<owner>/<repo>` parses but resolves to `https://github:<owner>/<repo>`, taking `github` as the hostname and the owner as the port, and fails at `git clone`. `AGENTS.md` and `docs/PUBLISHING.md` additionally used a bare `github:` shorthand that Pi's `parseGitUrl` rejects outright.
- **Memory mutations now use schema-safe action tools** ([#151](https://github.com/chandra447/pi-hermes-memory/issues/151)): `memory_add`, `memory_replace`, and `memory_remove` expose the fields each operation requires, so malformed calls fail validation before they can enter mutation logic.
- **Test runs now have a bounded per-file timeout** ([#155](https://github.com/chandra447/pi-hermes-memory/issues/155)): `TEST_TIMEOUT` defaults to 120 seconds, detects GNU/macOS timeout utilities when available, reports the exact hanging test file, and preserves the existing fallback when no timeout utility is installed.
- **Correction detection now saves the latest user correction** ([#156](https://github.com/chandra447/pi-hermes-memory/issues/156)): recent user messages are scanned newest-first so a later correction cannot be replaced by an earlier unrelated user message.
- **Project memory follows the active session project** ([#157](https://github.com/chandra447/pi-hermes-memory/issues/157)): project stores, SQLite synchronization, and project-aware handlers rebind when a session changes project, preserving the correct project scope.

### Changed

- **Minimum supported Pi corrected to 0.80.1, and now verified in CI**: `peerDependencies` declared `>=0.74.0`, but `src/handlers/review-memory-ops.ts` imports `@earendil-works/pi-ai/compat`, a subpath that does not exist before 0.80.1 — so every user on 0.74 through 0.79.x got `ERR_PACKAGE_PATH_NOT_EXPORTED` and no extension at all, while `package.json` told them they were supported. The floor is corrected, and a new `min-sdk` CI job installs exactly the declared minimum and type-checks against it, so the advertised range can no longer drift from reality. The regular `check` job could never catch this: it installs whatever the devDependency range resolves to, which is always new enough.

### Upgrading

- **Nothing changes until you pin something.** With no `STANDING.md` on disk — every existing install — the injected system prompt is byte-identical to 0.9.2. `policy-only` still means stored Markdown memories stay out of the prompt; what it no longer means is "nothing but policy", since anything you explicitly pin is now always present. That is a change to a previously documented guarantee, so it is stated here rather than left to be discovered.
- **The peer floor bump cannot block an install.** Pi's package manager never reads `peerDependencies`; the range is advisory metadata. Users below 0.80.1 were already unable to load the extension at all.
- **During the upgrade window only**, a 0.9.2 session and an upgraded session consolidating the *same* target concurrently can overlap: the old build does not heartbeat, so the new one may reclaim its lease after 45s. Markdown writes stay serialized by the mutation lock, so the worst case is that one redundant consolidation's result is superseded — no entry loss or corruption. It resolves as soon as every session is on the new build.

## [0.9.2] - 2026-07-30

### Fixed

- **Auto-consolidation no longer dies on a timeout the manual path never had** ([#136](https://github.com/chandra447/pi-hermes-memory/issues/136), reported by [@jasonrr](https://github.com/jasonrr)): `consolidationTimeoutMs` defaulted to 60s, but `/memory-consolidate` quietly floored itself at 180s while the over-capacity auto path passed the raw 60s straight to a `pi -p` child. A consolidation pays child-process boot plus a full LLM turn, so on stock defaults the auto path was killed mid-run every time — 100% failure on slower models or near-full memory, while manual runs of the same memory succeeded. The default is now **180000** and both paths use the configured value verbatim; the manual floor that hid the mismatch is gone. A configured value below the default is still honored, but `loadConfig` warns at startup that it is likely to be killed mid-run.
- **Auto-consolidation failures are surfaced instead of swallowed** ([#135](https://github.com/chandra447/pi-hermes-memory/issues/135), reported by [@jasonrr](https://github.com/jasonrr)): `triggerConsolidation` returns a specific reason for every failure mode — lock contention, spawn failure, non-zero exit, timeout kill — and `MemoryStore` discarded all of it in a bare `catch {}`, returning the unchanged `Memory at N/M chars...` capacity error. Every mode looked identical to a memory that was simply full, and the auto path was undiagnosable from outside. The reason is now appended to the tool result (`... Auto-consolidation attempted but failed: <reason>`) and logged once per failure. A consolidation that ran successfully but freed no space is reported distinctly (`Auto-consolidation ran but did not free enough space.`), as is a reload failure after a successful consolidation.

## [0.9.1] - 2026-07-27

### Changed

- **Global skills return to `~/.pi/agent/pi-hermes-memory/skills/`** ([#126](https://github.com/chandra447/pi-hermes-memory/issues/126), reported by [@kdejaeger](https://github.com/kdejaeger)): 0.9.0 moved them into Pi's own `~/.pi/agent/skills/` to eliminate a shadowing bug. That fixed the bug by deleting one of the two directories, and took a deliberate design property with it — skills this extension curates from your sessions were mixed in with skills you installed yourself, so you could no longer wipe or audit ours without picking through yours. Worse, `skill_manage delete` gained the ability to remove hand-written skills it never created. Skills are separated by who writes them again.
- **`skill_manage delete` can no longer target Pi's global skills root.** It reaches only this extension's own global directory and the active project's. Skills you installed yourself are out of its blast radius.

### Fixed

- **Silent write-loss on shadowed global skill names, fixed at the source** ([#125](https://github.com/chandra447/pi-hermes-memory/issues/125)): Pi keys skills by name, first-loaded wins, and its own `~/.pi/agent/skills/` outranks anything an extension contributes via `resources_discover`. Creating a global skill under a name already present there wrote a file Pi never loads and reported success. Rather than removing one of the directories, `skill_manage` now **refuses** such a write and names both paths, so the shadowed state cannot be created in the first place. Project scope is unaffected — only the global root collides.

### Upgrading

If you ran 0.9.0, the skills it relocated into `~/.pi/agent/skills/` **stay there** and keep working. They are not moved back automatically: 0.9.0's migration renamed each skill and then removed its source directory without recording a manifest, and skill frontmatter carries no provenance field, so there is no reliable way to tell which skills in Pi's root came from this extension and which are yours. Moving files out of your global root on a guess would be a worse version of the mistake being corrected here. Move any you want back by hand, or open an issue and a confirmation-gated `/memory-skills reclaim` will be added.

## [0.9.0] - 2026-07-26

### Changed

- **Global skills moved to `~/.pi/agent/skills/`.** `skill_manage` with `scope: "global"` previously wrote to a private `~/.pi/agent/pi-hermes-memory/skills/`. Existing global skills are relocated automatically on first run. Because that directory is Pi's own user-skills root, `/memory-skills` now also lists skills you wrote by hand or that another tool installed there. See the #125/#126 entry below for why the private directory could not stay.
- **Project identity follows the Git repository, not the working directory name.** Running Pi from a linked worktree or a subdirectory of a repository now resolves to the repository's project scope. Directories that already exist under the old cwd-basename identity keep being used, so nothing is orphaned on upgrade.

### Fixed

- **Git worktrees each became their own project** ([#120](https://github.com/chandra447/pi-hermes-memory/issues/120)): project-scoped memory and skills were keyed off `path.basename(cwd)`, so running Pi in a linked worktree wrote to `projects-memory/<worktree-name>/`. Deleting the worktree after merging stranded that memory and those skills where the main checkout could never see them. Inside a Git repository the project name is now the *repository* root's basename — resolved from the worktree's `.git` pointer and its `commondir`, with no `git` subprocess — so every worktree and every subdirectory of a repository shares one identity. An existing `projects-memory/<cwd-basename>/` store still wins over a newly derived repository name, so upgrading never orphans memory written under the old identity.
- **Global skills were permanently shadowed by Pi's own skills root** ([#125](https://github.com/chandra447/pi-hermes-memory/issues/125), [#126](https://github.com/chandra447/pi-hermes-memory/issues/126)): `skill_manage` with `scope: "global"` wrote to `~/.pi/agent/pi-hermes-memory/skills/`, which the extension then contributed as an extra scan root. Pi keys skills by name, first-loaded wins, and its own `~/.pi/agent/skills/` is auto-discovered at higher precedence — so any name present in both places produced a collision warning every session **and** silently ignored our copy, making `skill_manage` edits a no-op against the skill the agent actually loaded. Global skills now live in `~/.pi/agent/skills/` alongside every other user skill, and only the project skills directory is contributed via `resources_discover`. Existing skills are moved out of the private directory on first run; a name that already exists in Pi's root is left untouched and reported rather than clobbered. `SKILL_TOOL_DESCRIPTION` now states the on-disk path for each scope.

### Performance

- **Session start no longer churns SQLite connections** ([#124](https://github.com/chandra447/pi-hermes-memory/pull/124), thanks [@Fraguinha](https://github.com/Fraguinha)): `AtomicLockCoordinator` opened and closed a fresh connection for every `tryAcquire`/`isCurrentOwner`/`release` — each open running PRAGMA setup plus `CREATE TABLE IF NOT EXISTS`, each close triggering a WAL checkpoint — and `syncMarkdownMemoriesToSqlite` constructed a new coordinator per file. On a 2.5 MB `sessions.db` this accounted for **16.7s of better-sqlite3 CPU per `/new` or `/resume`, now 3.7s**. Connections are cached per coordinator and coordinators are shared per database path, so every lock site (markdown mutations, consolidation, corruption recovery, legacy-root migration) reuses one connection instead of leaking one per call.

## [0.8.3] - 2026-07-26

> Tagged but never published to npm; its fixes ship in 0.9.0.

### Fixed

- **Compiled Pi failed to load the extension at all** ([#117](https://github.com/chandra447/pi-hermes-memory/issues/117)): `src/extension-root-migration.ts` resolved `better-sqlite3` at module scope, and `src/index.ts` imports it during extension load. Compiled Pi runs on Bun, whose resolver cannot find `better-sqlite3` (nor its transitive `bindings`) from an on-disk extension file, so every session started with `Failed to load extension: ResolveMessage: Cannot find package 'better-sqlite3'` and the whole extension was dead. The legacy-root migration now resolves SQLite lazily and routes through `bun:sqlite` under Bun, matching what `db.ts` and `atomic-lock-coordinator.ts` already did. Those two also defer their native load out of module scope, so an ABI mismatch now surfaces as an actionable in-session error (the recovery guidance added in 0.8.2) instead of a fatal extension-load failure.
- **`memory_search` silently missed natural-language queries with uppercase connectors** ([#122](https://github.com/chandra447/pi-hermes-memory/issues/122), [#127](https://github.com/chandra447/pi-hermes-memory/pull/127)): a query like `DO NOT USE FIND /` was classified as raw FTS5 syntax because of the uppercase `NOT`, the unquoted `/` then failed to parse, and the parse error was flattened into "no memories found" with the safe fallback skipped — while the same query in lowercase worked. Both `memory_search` and `session_search` now retry as quoted natural language when (and only when) the raw query fails to parse, preserving `target`/`project`/`limit` filters on the retry. Intentional operator queries such as `pnpm OR AEST` keep their exact semantics.

## [0.8.2] - 2026-07-21

### Fixed

- **Silent memory data loss after external `MEMORY.md` edits** ([#112](https://github.com/chandra447/pi-hermes-memory/issues/112), [#113](https://github.com/chandra447/pi-hermes-memory/pull/113)): manual truncate/`cp` races could return `success: true` with stale usage while the live Markdown file was empty and the SQLite search mirror was wiped. Mutations now treat disk as source of truth, refresh usage/entry counts from disk, retry post-publish fingerprint mismatches, and always reconcile SQLite via the existing mutation observer (including failed writes). Exhausted external-write conflicts point at `/memory-sync-markdown`.
- **Immediate `database is locked` under concurrent Pi writers** ([#110](https://github.com/chandra447/pi-hermes-memory/pull/110), [#113](https://github.com/chandra447/pi-hermes-memory/pull/113)): `DatabaseManager` now sets `PRAGMA busy_timeout = 5000` so short overlapping writers serialize instead of failing immediately.
- **Homebrew Pi `better-sqlite3` ABI mismatch** ([#111](https://github.com/chandra447/pi-hermes-memory/issues/111), [#114](https://github.com/chandra447/pi-hermes-memory/pull/114)): when the native addon was compiled for a different Node ABI than the runtime hosting Pi, load failures are detected, one automatic `npm rebuild better-sqlite3` is attempted against the current Node, and remaining failures return a clear recovery path (including brew/npm guidance).
- **`skill_manage` patch content format corruption** ([#107](https://github.com/chandra447/pi-hermes-memory/issues/107), [#115](https://github.com/chandra447/pi-hermes-memory/pull/115)): free-form LLM patch payloads (JSON arrays/objects, empty bodies, injected `##` headers) could wipe or splice skill sections. Patch now accepts structured section fields (`procedure_steps` / `pitfalls` / `verification_steps` / `when_to_use`), coerces JSON string arrays into Markdown lists, and rejects unsafe payloads. Prompts steer structured patch and prefer `update` for multi-section rewrites.

## [0.8.1] - 2026-07-14

### Fixed

- **Published package exposed unusable `check`/`test` scripts** ([#108](https://github.com/chandra447/pi-hermes-memory/issues/108)): `npm run check` and `npm test` are source-checkout-only (they need TypeScript, `tsconfig.json`, and `tests/`, none of which ship in the production tarball). Running them after `pi install` now fails with a clear message pointing at a git clone + `npm install`, instead of cryptic `tsc: not found` / `tests/run-all.sh: not found` errors. Runtime extension behavior is unchanged; CI still runs these scripts before publish.

## [0.8.0] - 2026-07-12

### Fixed

- **`--no-extensions` silently stripped provider auth adapters from child subprocesses** ([#94](https://github.com/chandra447/pi-hermes-memory/issues/94)): child `pi -p` invocations pass `--no-extensions` to skip loading settings.json packages, which also dropped OAuth billing adapters (e.g. `pi-claude-oauth-adapter`) — causing Claude Pro/Max subscription requests from consolidation/flush/correction/review subprocesses to silently rebill as paid "extra usage". Sibling packages matching the `*-oauth-adapter`/`*-auth-adapter` naming convention (including scoped packages) are now auto-detected via their `package.json` `pi.extensions` manifest and re-added to child invocations automatically — no hardcoded adapter list, so a future `xai-oauth-adapter` or similar is picked up without a code change. A new `childExtensionPaths` config option lets users explicitly re-add any other extension.
- **Sensitive prompt payload leaked via argv** ([#95](https://github.com/chandra447/pi-hermes-memory/issues/95)): child `pi -p` subprocess invocations (background review fallback, session flush, correction save, consolidation) now write the review/flush/consolidation prompt — which includes current memory, user profile, project memory, and recent transcript — to a private temp file (`0600`, per-invocation temp directory) and pass it via `@<path>` instead of embedding the raw text on the command line. Prevents the prompt from being captured by AV/EDR command-line logging (e.g. Windows Defender Protection History) or `ps`-style process listings. The temp file is deleted immediately after the child process exits.
- **Corrupt-DB recovery fork-storm** ([#96](https://github.com/chandra447/pi-hermes-memory/issues/96)): `DatabaseManager` corruption recovery is now gated behind a cross-process advisory lock — concurrent processes wait instead of independently quarantining and rebuilding — with a circuit breaker after repeated recovery failures and bounded backup/temp-file retention. A lock held by a process that's alive but wedged (blocked I/O, suspended) is now reclaimable once its lease exceeds a staleness threshold, and the destructive rebuild rename verifies it still holds the lease immediately before publishing so a resumed stale holder aborts instead of racing the current owner.
- **Duplicate consolidation subprocesses and unserialized memory mutations** ([#97](https://github.com/chandra447/pi-hermes-memory/issues/97), [#99](https://github.com/chandra447/pi-hermes-memory/issues/99)): concurrent writers to the same Markdown target (add/replace/remove, consolidation, session flush) are now serialized through a token-owned lock, and a content-fingerprint check immediately before every publish detects and safely retries around external/concurrent edits instead of silently overwriting them. Duplicate consolidation subprocess spawns for the same target are also deduplicated.
- **Orphaned SQLite search rows never self-heal** ([#98](https://github.com/chandra447/pi-hermes-memory/issues/98)): the SQLite `memory_search` mirror now reconciles against Markdown (the source of truth) on every mutation, automatically pruning rows for entries that were removed, deduplicated, or rewritten in Markdown instead of accumulating permanent orphans that only manual `sqlite3` surgery could clear. The reconciliation pass covers whole scopes (project or target) whose Markdown file was deleted entirely, not just individually-removed entries.
- **Unbounded `session_search` output could blow the model's context window** ([#100](https://github.com/chandra447/pi-hermes-memory/pull/100)): a single indexed message could produce a multi-million-character tool result. Legacy `session_search` snippets are now bounded to 1,200 characters by default (configurable 100–4,000 via a new `snippetChars` argument), and every response path — including zero-result and error responses — enforces a hard 50 KiB aggregate ceiling. Truncation is reported via `outputChars`/`outputTruncated`/`truncatedCount` metadata instead of duplicating the full oversized text into the tool's `details` payload.
- **Runaway child `pi` process trees could hang indefinitely** ([#105](https://github.com/chandra447/pi-hermes-memory/issues/105), [#106](https://github.com/chandra447/pi-hermes-memory/pull/106)): Pi's own child-process timeout only sends `SIGTERM` and considers the child handled once the signal is *sent*, not once it *exits* — a child that traps or ignores `SIGTERM` (e.g. during an unbounded invalid memory-tool retry loop) could run forever, and only the direct child was ever targeted, not its descendants. Every non-interactive child `pi` invocation (review, flush, correction, consolidation) now runs behind a bundled process-tree watchdog that enforces the timeout independently, escalates from graceful `SIGTERM` to a hard, whole-tree `SIGKILL` (POSIX process groups; `taskkill /T /F` on Windows), and routes cancellation through a private marker file instead of forwarding `AbortSignal` directly into the watchdog process.
- **Background review silently dropped a turn on a transient direct-transport failure**: unlike flush, correction detection, and consolidation, the background-review handler didn't catch exceptions from the in-process direct completion path, so a throw skipped the subprocess fallback entirely instead of falling back like its siblings. Found during post-merge verification; now wrapped in the same try/catch pattern as the other three handlers.
- **`session_search`'s `snippetChars` argument accepted non-finite input**: `snippetChars: NaN` bypassed the numeric clamp (unlike the adjacent `limit` argument, which already guarded against this) and silently produced an empty snippet instead of falling back to the default. Found during post-merge verification; now guarded the same way as `limit`.

### Changed

- **In-process direct transport extended to flush, correction save, and consolidation**: session flush, correction detection, and the manual `/memory-consolidate` command now try the same in-process `completeSimple()` transport background review already defaulted to, falling back to a `pi -p` subprocess only on failure. Since there's no subprocess on the common path, this also structurally sidesteps both the argv-leak (#95) and auth-adapter-stripping (#94) issues rather than just working around them — `ctx.modelRegistry` already carries whatever OAuth/billing headers any installed adapter registered, regardless of vendor. The automatic over-capacity consolidator (`MemoryStore`'s internal `setConsolidator` hook) stays subprocess-only by design, since it has no `ExtensionContext` access. Consolidation additionally requires a direct-mode result to have actually freed space (`appliedCount > 0`) before skipping the subprocess fallback, since an empty result there is a functional failure, not a normal outcome.

## [0.7.22] - 2026-06-28

### Fixed

- **Release dependency alignment**: aligned direct `@earendil-works/pi-ai` and `@earendil-works/pi-tui` package ranges with `@earendil-works/pi-coding-agent` 0.80.2 so `npm install` stays lockfile-clean and TypeScript sees a single compatible Pi TUI type surface in CI.

## [0.7.21] - 2026-06-28

### Fixed

- **Custom Pi session directory indexing** ([#90](https://github.com/chandra447/pi-hermes-memory/pull/90)): `/memory-index-sessions` now respects `PI_CODING_AGENT_SESSION_DIR`, so users with custom session storage do not need symlinks.
- **Legacy `sessions.db` project-column migration** ([#91](https://github.com/chandra447/pi-hermes-memory/pull/91)): older SQLite indexes missing `project` columns on `sessions` or `memories` now migrate automatically and backfill `sessions.project` from the session `cwd`, fixing repeated `no such column: project` errors after upgrades.

## [0.7.20] - 2026-06-25

### Fixed

- **Self-healing corrupt SQLite database** ([#86](https://github.com/chandra447/pi-hermes-memory/issues/86)): `DatabaseManager.open()` now runs `PRAGMA quick_check` before and after schema initialization and performs a lossless row-level rebuild (read readable rows → fresh DB → `foreign_key_check` + `quick_check` → atomic swap → quarantine original) when corruption is detected, falling back to recreate-empty only if the rebuild fails. A new `withCorruptionRecovery()` wrapper catches `SQLITE_CORRUPT`/"malformed" errors on writes (including the `message_end` live indexer and `session_shutdown` upsert paths) and heals + retries once, so a torn DB self-heals instead of logging `⚠️ Live session indexing failed` on every turn indefinitely. Also restores `wal_autocheckpoint` to SQLite's default (1000, was 100) to narrow the torn-write window.
- **Graceful close on corrupt handle**: `DatabaseManager.close()` now wraps `this.db.close()` in a try/catch so the recovery `close()` → reopen path doesn't propagate a throw from a corrupt database handle.

## [0.7.19] - 2026-06-23

### Fixed

- **Bounded startup session backfill** ([#83](https://github.com/chandra447/pi-hermes-memory/issues/83), [#84](https://github.com/chandra447/pi-hermes-memory/pull/84)): startup no longer synchronously parses the full session history. The `session_start` backfill now does a stat-only discovery pass and only parses files without matching stored size/mtime metadata, capped at 50 files per startup, instead of calling `indexAllSessions` on every Pi launch. Eliminates multi-second startup stalls for users with large session archives.
- **Newest-first backfill ordering** ([#85](https://github.com/chandra447/pi-hermes-memory/pull/85)): `indexChangedSessions` now sorts changed files by modification time descending before applying the per-startup cap, so recently crashed sessions are indexed on the next startup instead of waiting behind old historical files.
- **Shutdown metadata sync** ([#85](https://github.com/chandra447/pi-hermes-memory/pull/85)): the `session_shutdown` handler now upserts `session_files` metadata after indexing, so stored size/mtime reflects the final on-disk state. Prevents every startup from re-parsing recently-closed sessions whose metadata had gone stale.

### Fixed

- **Failure-memory consolidation** ([#68](https://github.com/chandra447/pi-hermes-memory/issues/68)): `failures.md` now participates in both automatic and manual consolidation flows, so full failure memory no longer gets stuck in a persistent overflow state while other core memory targets can recover.

### Changed

- **Skill tool naming** ([#66](https://github.com/chandra447/pi-hermes-memory/issues/66)): the procedural-skill management tool is now exposed as `skill_manage` to make its purpose explicit and reduce accidental use as a generic skill-discovery tool.

## [0.7.13] - 2026-05-27

### Fixed

- **Memory store maintenance for issue #52** ([#59](https://github.com/chandra447/pi-hermes-memory/pull/59), [#52](https://github.com/chandra447/pi-hermes-memory/issues/52)): failure memories now respect configured caps and exact dedupe, `memory remove` can accept the formatted text copied directly from `memory_search` results, and successful memory mutations return concise metadata instead of dumping large entry lists.

### Changed

- Failure-memory writes now use the same guarded add path as other memory targets, so overflow handling and validation stay consistent across stores.
- The SQLite memory mirror now normalizes pasted search-result text the same way as the Markdown source of truth, keeping remove/replace behavior aligned.

## [0.7.12] - 2026-05-27

### Fixed

- **FTS query normalization for `memory_search` and `session_search`** ([#58](https://github.com/chandra447/pi-hermes-memory/pull/58)): multi-word natural-language queries now behave like term-wise searches instead of accidental exact-phrase matches, while explicit quoted phrases and valid FTS operators still work.
- **Project memory auto-consolidation** ([#51](https://github.com/chandra447/pi-hermes-memory/pull/51)): project-scoped memory writes now follow the same auto-consolidation retry flow as the global store when limits are hit.
- **WAL growth controls on SQLite connections** ([#56](https://github.com/chandra447/pi-hermes-memory/pull/56)): SQLite setup now bounds WAL growth with `wal_autocheckpoint`, `journal_size_limit`, and a best-effort checkpoint on close.

### Changed

- Main now includes the merged WAL follow-up from [#56](https://github.com/chandra447/pi-hermes-memory/pull/56) together with its underlying runtime change commit (`761400d`) and the later search-fix merge from [#58](https://github.com/chandra447/pi-hermes-memory/pull/58).

## [0.7.4] - 2026-05-13

### Added

- **Configurable correction detection patterns**: Strong, weak, and negative correction patterns plus weak-pattern directive words can now be overridden with optional config fields. Omitted fields preserve the existing defaults.

### Tests

- Config loading tests now use an injected temporary config path instead of writing to `~/.pi/agent/hermes-memory-config.json`.

## [0.7.3] - 2026-05-12

### Added

- **Configurable memory policy prompt** ([#26](https://github.com/chandra447/pi-hermes-memory/pull/26)): `policy-only` mode now supports `memoryPolicyStyle` (`full`, `compact`, `custom`, or `none`) and `memoryPolicyCustomText`. The default `full` style preserves the existing v0.7 policy prompt behavior.

### Fixed

- **Bun runtime SQLite compatibility** ([#27](https://github.com/chandra447/pi-hermes-memory/pull/27), [#25](https://github.com/chandra447/pi-hermes-memory/issues/25), [#24](https://github.com/chandra447/pi-hermes-memory/issues/24)): Added a runtime fallback from `better-sqlite3` to `bun:sqlite` in `src/store/db.ts` so memory and search features do not crash when loaded in Bun contexts.
- **Safer DB initialization across runtimes** ([#27](https://github.com/chandra447/pi-hermes-memory/pull/27)): PRAGMA setup now consistently enables `journal_mode=WAL` and `foreign_keys=ON` for each connection, and legacy target-constraint migration handling is hardened to avoid partial schema updates.

## [0.7.2] - 2026-05-11

### Fixed

- **Searchable project-memory backfill**: Startup now runs the same Markdown-to-SQLite sync used by `/memory-sync-markdown` after migrating legacy project folders. This makes memories in `~/.pi/agent/projects-memory/<project>/MEMORY.md` searchable via `memory_search` automatically, including entries copied forward from the old `~/.pi/agent/<project>/MEMORY.md` layout.
- **Project-scoped correction search**: Correction/failure memories captured while a project is active are now synced into SQLite with that project scope, so `memory_search` can retrieve them using the project filter.
- **Explicit project writes**: `target="project"` now routes to the project `MEMORY.md` target explicitly before mirroring the entry into SQLite.

### Tests

- Added coverage proving new-layout project Markdown is indexed into SQLite and returned by `memory_search`.
- Added coverage for project-scoped correction memory sync and explicit project target routing.

## [0.7.1] - 2026-05-11

### Fixed

- **Legacy project memory migration**: Users upgrading from the old `~/.pi/agent/<project>/MEMORY.md` layout now keep their existing project memories. On startup, legacy project memory files are copied or merged into `~/.pi/agent/projects-memory/<project>/MEMORY.md` without deleting the old folders.
- **Markdown backfill compatibility**: `/memory-sync-markdown` now scans both the new `projects-memory/<project>` layout and legacy `~/.pi/agent/<project>` project folders, so existing project memories can still be imported into SQLite search.

### Tests

- Added migration coverage for copy, merge/dedupe, skip behavior, and legacy project backfill.

## [0.7.0] - 2026-05-11

### Added

- **Policy-only memory prompt by default**: The system prompt now appends a compact `<memory-policy>` instead of dumping full Markdown memory, project memory, recent failures, and the skill index into every new session.
- **Legacy injection escape hatch**: Set `memoryMode: "legacy-inject"` to restore the previous full prompt-injection behavior for users who rely on it.
- **Prompt context builder**: Centralized prompt assembly in `buildPromptContext()` with tests for policy-only and legacy modes.
- **Expanded `/memory-preview-context`**: Shows the active policy-only prompt by default, or the full legacy memory/skill blocks when legacy mode is enabled.
- **v0.7 docs and task plan**: Added the token-aware memory policy plan and future retrieval/router phases.

### Changed

- Memory is described and handled as searchable context, not always-on authority.
- The memory policy now accurately reflects current tool behavior:
  - `memory_search` searches durable user, global, project-scoped, and failure memories.
  - `session_search` searches indexed past conversation messages.
  - `skill` supports `list`, `view`, `create`, `patch`, `edit`, and `delete`.
- Category-filter guidance now avoids missing ordinary user/project/global memories; category filters are reserved for categorized failure/lesson memories.
- README, roadmap, in-app learning guide, Mermaid diagrams, and generated SVGs now describe policy-only as the default and `legacy-inject` as opt-in.
- Content scanner warnings now mention search and legacy prompt injection instead of implying all memory is always injected.

### Preserved From Recent PRs

- Project-scoped memory remains under `~/.pi/agent/projects-memory/<project>/`.
- Windows-safe atomic writes still use temp files next to their target files and `fs.rm()` cleanup.
- `reviewRecentMessages` and `flushRecentMessages` remain configurable and independently applied.

### Tests

- 362 automated tests across 23 test files.
- Added policy prompt tests covering default policy-only behavior, legacy prompt assembly, accurate memory tool guidance, and stale wording regressions.

## [0.6.5] - 2026-05-03

### Fixed

- **Background review no longer blocks interactive chat** ([#10](https://github.com/chandra447/pi-hermes-memory/issues/10)): The `turn_end` handler now spawns the review subprocess as fire-and-forget instead of `await`-ing it. `reviewInProgress` is reset immediately so the next review cycle can proceed. Notifications are delivered asynchronously via `.then()`.
- **Auto-review errors silenced on Windows** ([#9](https://github.com/chandra447/pi-hermes-memory/issues/9)): The auto-review error notification (`[hermes] auto-review failed (exit=...)`) has been removed. Auto-review is best-effort — subprocess failures (non-zero exits, timeouts, spawn errors) are silently ignored. The next review cycle will retry naturally.

## [0.2.0] - 2026-04-26

### Added

**Procedural Skills (`skill` tool)**
- New `skill` tool with actions: `create`, `view`, `patch`, `edit`, `delete`
- Skills stored as SKILL.md files in `~/.pi/agent/memory/skills/`
- Progressive disclosure — skill index (name + description only) injected into system prompt, full content loaded on demand via `skill view`
- Auto-extraction after complex tasks (8+ tool calls using 2+ distinct tool types in a single turn)
- Rate limited to 1 auto-extraction per session
- All skill writes pass through the same content scanner as memory writes
- New `/memory-skills` command to list all agent-created skills

**Auto-Consolidation**
- When `add()` would exceed the character limit, automatically trigger consolidation instead of returning an error
- Consolidation spawns a one-shot `pi.exec()` process that merges related entries and removes outdated ones
- Parent process reloads from disk after consolidation to stay in sync with changes
- New `/memory-consolidate` command for manual consolidation trigger
- Configurable via `autoConsolidate` setting (default: `true`)

**Correction Detection**
- Detect user corrections in real-time and trigger immediate memory save
- Two-pass pattern filter:
  - **Strong patterns** (always trigger): "don't do that", "I said...", "please don't...", "that's not what I..."
  - **Weak patterns** (need directive clause): "no, use yarn" triggers, "no worries" does not
  - **Negative patterns** (suppress false positives): "no worries", "actually looks great", "no problem", "stop there"
- Rate limited to 1 correction save per 3 turns
- Configurable via `correctionDetection` setting (default: `true`)

**Tool-Call-Aware Nudge**
- Background review now triggers based on tool call count OR turn count, whichever comes first
- Counts `toolCall` blocks from the session branch at `turn_end` time
- Default: triggers at 15 tool calls (configurable via `nudgeToolCalls`)
- Both turn and tool-call counters reset after each review

**Updated Background Review Prompt**
- `COMBINED_REVIEW_PROMPT` now explicitly references the `skill` tool
- Tells the agent to use `create` for new skills and `patch` for updating existing ones
- Single review pass can save both memories and skills

### Changed

- `MemoryStore.add()` is now async (returns `Promise<MemoryResult>`) to support consolidation
- Consolidator injected via `setConsolidator()` to avoid circular imports
- Background review counts tool calls from session branch instead of relying on events

### Configuration

New settings in `~/.pi/agent/hermes-memory-config.json`:

| Setting | Default | Description |
|---|---|---|
| `autoConsolidate` | `true` | Auto-merge when memory hits capacity |
| `correctionDetection` | `true` | Detect user corrections and save immediately |
| `nudgeToolCalls` | `15` | Tool calls before background review triggers |

### Tests

- 218 total tests (up from 119 in v0.1.0)
- 99 new tests covering: auto-consolidation (9), correction detection (35), tool-call nudge (6), skill store (27), skill tool (10), skill auto-trigger (6)

### Files Changed

**New files (7 source + 6 test):**
- `src/store/skill-store.ts` — SkillStore class with CRUD, frontmatter parsing, progressive disclosure
- `src/tools/skill-tool.ts` — `skill` LLM tool registration and execute
- `src/handlers/auto-consolidate.ts` — Consolidation trigger and `/memory-consolidate` command
- `src/handlers/correction-detector.ts` — Two-pass correction detection and immediate save
- `src/handlers/skill-auto-trigger.ts` — Auto-extract skills after complex tasks
- `src/handlers/skills-command.ts` — `/memory-skills` command
- `tests/handlers/auto-consolidate.test.ts`
- `tests/handlers/correction-detector.test.ts`
- `tests/handlers/skill-auto-trigger.test.ts`
- `tests/store/skill-store.test.ts`
- `tests/tools/skill-tool.test.ts`

**Modified files (8):**
- `src/index.ts` — Wire all new handlers, tools, commands, and system prompt injection
- `src/types.ts` — New interfaces (`ConsolidationResult`, `SkillIndex`, `SkillDocument`, `SkillResult`) + config fields
- `src/constants.ts` — New prompts (`CONSOLIDATION_PROMPT`, `CORRECTION_SAVE_PROMPT`, `SKILL_TOOL_DESCRIPTION`), correction patterns, updated `COMBINED_REVIEW_PROMPT`
- `src/config.ts` — Parse new config fields (`autoConsolidate`, `correctionDetection`, `nudgeToolCalls`)
- `src/store/memory-store.ts` — `add()` async, `setConsolidator()` injection, reload-after-consolidation
- `src/tools/memory-tool.ts` — `await store.add()`
- `src/handlers/background-review.ts` — Tool-call counting, OR trigger logic
- `tests/store/memory-store.test.ts` — All `add()` calls migrated to `await`, new config fields in test fixtures

---

## [0.1.0] - 2026-04-20

### Added

- Persistent memory via `MEMORY.md` + `USER.md` with `§` delimiter
- Real-time `memory` tool (add / replace / remove) for the LLM
- Content scanning: prompt injection, role hijacking, secret exfiltration, invisible unicode
- Background learning loop (every N turns via `pi.exec`)
- Session flush before compaction and shutdown
- `/memory-insights` command
- Frozen snapshot injection into system prompt (preserves Pi's prompt cache)
- Atomic writes (temp + rename)
- 119 automated tests, 0 type errors
