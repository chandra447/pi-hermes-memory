# memory-commands Specification

## Purpose
User-facing `/memory-*` commands that inspect, onboard, switch, preview, reconcile, and manually consolidate persistent memory, together with their arguments, notifications, and output formats.

## Requirements

### Requirement: `/memory-insights` shows stored memory
The extension SHALL register `/memory-insights` to display the global memory, user profile, optional active project memory, and recall-usage summary via an `info` notification.

#### Scenario: Command output structure
- **WHEN** `/memory-insights` runs
- **THEN** it notifies once with `info` severity
- **AND** the output contains box-drawing characters and a "Memory Insights" heading
- **AND** a "MEMORY (your personal notes)" section lists memory entries numbered sequentially from 1
- **AND** a "USER PROFILE" section lists user entries numbered sequentially from 1
- **AND** when the active project store exists, a "PROJECT MEMORY: <project name>" section lists project entries

#### Scenario: Entry previews and empty sections
- **WHEN** an entry is longer than 100 characters
- **THEN** it is displayed as its first 100 characters followed by `...`
- **AND** a section with no entries displays `(empty)`
- **AND** entries with no length limit are shown in full, including Unicode content

#### Scenario: Usage section from search tracking
- **WHEN** a database manager with recall data is available
- **THEN** the output includes `USAGE — global memory: <tracked> of <total> entries recalled via memory_search`
- **AND** the top 5 recalled entries are listed sorted by recall count descending as `<rank>. <hits>x (last <YYYY-MM-DD>) — <excerpt>`
- **AND** excerpts collapse whitespace and truncate to 70 characters with `...`
- **AND** when entries exist but none were recalled, the section lists `(no recorded recalls yet — usage accrues as memory_search runs)`
- **AND** when an active project exists, its usage is rendered under `USAGE — project:<project name>: ...`

#### Scenario: Usage section omitted without database
- **WHEN** no database manager is provided or recall lookup fails
- **THEN** the output omits the usage section and still renders memory and user sections

### Requirement: `/memory-interview` onboarding flow
The extension SHALL register `/memory-interview` to optionally acknowledge existing user-profile entries and then send the onboarding interview prompt as a user message to the agent.

#### Scenario: Empty user profile
- **WHEN** `/memory-interview` runs and the user profile has no entries
- **THEN** it does not show an existing-entries notification
- **AND** it waits for the agent to be idle and sends the interview prompt as a user message

#### Scenario: Existing user profile acknowledged
- **WHEN** the user profile has one or more entries
- **THEN** it notifies with `info` severity including the entry count with correct singular/plural grammar (`entry` for 1, `entries` otherwise)
- **AND** lists each entry preview truncated at 80 characters with `...` when longer
- **AND** states that starting the interview will add to or update these
- **AND** still sends the interview prompt as a user message

#### Scenario: Interview prompt content
- **WHEN** the interview prompt is sent
- **THEN** it asks onboarding questions one at a time covering name, timezone, languages and tools, editor, communication style, work style, and anything else to remember
- **AND** it instructs saving each answer to the `user` target with `memory_add`, using `memory_replace` for updates
- **AND** it instructs acknowledging existing profile entries and asking whether to update, add to, or skip them

### Requirement: `/memory-switch-project` lists project memories
The extension SHALL register `/memory-switch-project` to list project-memory directories that contain a `MEMORY.md` file in the configured `projectsMemoryDir` (default `projects-memory` under the agent root) and show their entry counts.

#### Scenario: Projects found
- **WHEN** `/memory-switch-project` runs and project directories with `MEMORY.md` exist
- **THEN** it notifies with `info` severity under a "📁 Project Memory — Switch" heading a sorted list of project names with entry counts formatted as `<name> (<count> entry)` or `<name> (<count> entries)`
- **AND** each entry count is the number of non-empty strings produced by splitting that project's `MEMORY.md` on `\n§\n` and filtering out empty strings
- **AND** the output prints the extension host process's current working directory, not the session context working directory
- **AND** command arguments are ignored

#### Scenario: No projects found
- **WHEN** no project directory contains a `MEMORY.md` or the projects directory does not exist
- **THEN** it notifies with `info` severity that no project memories were found and explains that project memory is created by using `memory_add` with target `project`
- **AND** no error is thrown

### Requirement: `/memory-consolidate` manual consolidation
The extension SHALL register `/memory-consolidate` to manually trigger consolidation for the memory, user, and failure stores and, when a project store is bound, the active project store, reporting progress and per-target results.

#### Scenario: Targets and progress notifications
- **WHEN** `/memory-consolidate` runs
- **THEN** command arguments are ignored
- **AND** it notifies with `info` severity `🔄 Starting memory consolidation for <N> target(s)...`
- **AND** it consolidates targets labeled `memory`, `user`, `failure`, plus `project:<active project name>` (or `project` when no name is available) when an active project store exists
- **AND** the project target consolidates the project store's memory using tool target `project`
- **AND** for each target with entries it notifies with `info` severity `⏳ Consolidating <label>...` and invokes consolidation with the command signal, configured `consolidationTimeoutMs`, the full config as LLM configuration, the command context as direct context, the database, and the active project name

#### Scenario: Empty target is skipped
- **WHEN** a target has no entries
- **THEN** no child is spawned for that target
- **AND** its result line is `<label>: (empty, nothing to consolidate)`

#### Scenario: Per-target result format
- **WHEN** consolidation for a target succeeds
- **THEN** the store is reloaded from disk and the result line is `<label>: ✅ consolidated`
- **AND** when a positive rounds count is reported it appends ` (<N> round)` or ` (<N> rounds)`
- **AND** when the result is partial it appends ` ⚠️ partial: <error or "incomplete">`
- **AND** when consolidation does not succeed the result line is `<label>: ❌ <error>`
- **AND** the final `info` notification is headed `🔄 Memory Consolidation` and lists every target's result line

#### Scenario: Direct transport and stale command context
- **WHEN** transport is configured as `direct` and the direct completion applies operations
- **THEN** the manual command uses direct transport with the command context instead of spawning a child
- **AND** failures of the command context's notification method (for example after a session reload) are swallowed so the command completes without throwing

### Requirement: `/learn-memory-tool` guide menu
The extension SHALL register `/learn-memory-tool` to open an interactive memory guide menu and notify `info` content for the selected section.

#### Scenario: Menu options and selection
- **WHEN** `/learn-memory-tool` runs
- **THEN** it opens a selection titled "Pi Hermes Memory Guide" with the options "📦 What Gets Saved", "🔧 Tools Available", "📋 Commands", "✅ Best Practices", "🔄 How Memory Flows", "🏗️ Architecture", and "❓ Troubleshooting"
- **AND** command arguments are ignored
- **AND** if the selection is cancelled or falsy, the handler returns without notifying

#### Scenario: Section content
- **WHEN** a section is selected
- **THEN** the guide notifies with `info` severity content for that section, including the section heading
- **AND** "📦 What Gets Saved" describes the memory, user, failure, skill, and extended storage targets with limits and memory categories
- **AND** "🔧 Tools Available" describes the memory actions and targets, skill_manage actions, session_search, and memory_search filters
- **AND** "📋 Commands" lists the user-facing `/memory-*` commands
- **AND** "✅ Best Practices" lists what to save and what not to save
- **AND** "🔄 How Memory Flows" describes the session memory lifecycle and legacy mode
- **AND** "🏗️ Architecture" describes the default policy-only context and legacy injected blocks
- **AND** "❓ Troubleshooting" lists common problems and their remedies

### Requirement: `/memory-preview-context` shows injected context
The extension SHALL register `/memory-preview-context` to preview the memory policy prompt in `policy-only` mode and the legacy context blocks in `legacy-inject` mode.

#### Scenario: Policy-only mode preview
- **WHEN** memory mode is `policy-only` (the default)
- **THEN** the output shows `Mode: policy-only` and `Policy style: <style>` where style defaults to `full`
- **AND** shows the resolved policy prompt for style `full` (default), `compact`, or `custom`
- **AND** `custom` uses `memoryPolicyCustomText` when it has non-whitespace content, otherwise falls back to the compact prompt
- **AND** style `none` shows `No memory policy context is injected for this policy style.` and no policy block
- **AND** the output states that full Markdown memories are not injected in this mode
- **AND** when `skillsEnabled` is false, the built-in policy prompt omits skill guidance blocks

#### Scenario: Legacy-inject mode preview
- **WHEN** memory mode is `legacy-inject`
- **THEN** the output includes an "Injected Context Preview" heading
- **AND** shows the memory block under `── MEMORY + USER + RECENT FAILURES ──` when non-empty
- **AND** shows the project block under `── PROJECT MEMORY (<project name>) ──` when a project store exists and the block is non-empty
- **AND** if no blocks exist, displays `No memory context blocks are currently injected.`

#### Scenario: Standing instructions block
- **WHEN** a standing-instructions store has a non-empty rendered block
- **THEN** both modes append a `── STANDING INSTRUCTIONS (always injected) ──` section with the rendered block
- **AND** when pinned instructions were omitted for exceeding the budget, the output warns with their count
- **AND** the final line reports `Blocks shown: <count>`

### Requirement: `/memory-sync-markdown` reconciles SQLite with Markdown
The extension SHALL register `/memory-sync-markdown` to reconcile the SQLite memory mirror with authoritative Markdown files for global memory, user profile, failures, and project memory scopes.

#### Scenario: Command progress and completion output
- **WHEN** `/memory-sync-markdown` runs
- **THEN** it first notifies `🔄 Reconciling the SQLite search mirror with Markdown memories...` with `info` severity
- **AND** it performs a full forced reconciliation
- **AND** on success it notifies with `info` severity text containing `Markdown → SQLite sync complete!`, files scanned, entries scanned, imported count, skipped duplicates, removed orphaned rows
- **AND** when projects were scanned it includes the project count
- **AND** when warnings exist it lists at most 5 warnings followed by `... and <N> more` when truncated
- **AND** it notes that re-running is safe because existing rows are de-duplicated

#### Scenario: Reconciliation is idempotent and repairs drift
- **WHEN** the command runs repeatedly over unchanged Markdown
- **THEN** existing entries are not duplicated and duplicates are counted as skipped
- **AND** orphaned SQLite rows for scopes no longer present in Markdown are removed while other targets and projects are preserved
- **AND** a forced run repairs SQLite content drift that preserves row count, including a same-size file rewrite with preserved mtime
- **AND** a project scope whose Markdown file is deleted has its SQLite rows pruned

#### Scenario: Failure notification
- **WHEN** reconciliation throws
- **THEN** the command notifies with `error` severity prefixed `❌ Markdown sync failed:` and the error message
- **AND** no progress notification is treated as success

#### Scenario: Project scope safety
- **WHEN** a SQLite project scope names an unsafe or missing project directory, or a project directory or `MEMORY.md` is a symlink
- **THEN** that scope is reconciled as empty without reading outside the projects-memory root and without following symlinks
- **AND** a missing canonical project file is treated as empty even if a legacy backup exists
- **AND** project directories under the legacy `~/.pi/agent/<project>` layout are discovered and backfilled

#### Scenario: Mutation lock coordination
- **WHEN** a Markdown file has an active mutation lock
- **THEN** reconciliation waits for that mutation before reading and reconciling the file

#### Scenario: Startup scoped reconciliation
- **WHEN** startup reconciliation supplies `onlyProjects`
- **THEN** it reconciles the global files plus only the listed project scopes (or globals only for an empty list)
- **AND** it records no fingerprints and prunes no rows for unscanned projects
- **AND** a listed project whose file is gone is still reconciled and its stale rows pruned

#### Scenario: Legacy database migration before sync
- **WHEN** a legacy global directory is provided to migration-then-sync
- **THEN** extension-root migration runs before reconciliation
- **AND** a critical `sessions.db` migration failure aborts with an error before syncing
- **AND** the success callback runs after migration completes

### Requirement: Project-scoped operations follow the session working directory
The extension SHALL bind project-scoped memory stores from the active session working directory rather than the factory process working directory, so project writes and commands that use the active project store target the session's project.

#### Scenario: Session cwd differs from launch cwd
- **WHEN** the extension starts from one directory and a session runs in another directory
- **THEN** project-scoped memory writes land in the session directory's project memory file and not the launch directory's file
- **AND** prompt context and `/memory-consolidate`, `/memory-insights`, and `/memory-preview-context` reflect the session project's memory
- **AND** `/memory-switch-project` does not select a project and prints the host process working directory instead of the session directory

### Requirement: Partial Markdown sync failure notification
When Markdown synchronization completes with one or more failure entries, `/memory-sync-markdown` SHALL notify with error severity prefixed `❌ Markdown sync failed:`, report the failed scope count and first failure, and state that re-running retries failed scopes; scopes that succeeded SHALL remain and complete-sync success SHALL NOT be reported.

#### Scenario: Command reports partial sync failure without rolling back successful scopes
- **WHEN** `/memory-sync-markdown` runs with one scope failing and another importing entries
- **THEN** it notifies with `❌ Markdown sync failed:`, the failed scope count, the first failure, and retry guidance; the successful scope's SQLite rows remain and no completion-success text is shown

### Requirement: Maintenance status
/memory-maintenance with no argument or status SHALL report local automatic history and consolidation phases, counts, partial coverage and sanitized pause or failure reasons without raw memory, prompts, paths or credentials.

#### Scenario: Cold inspection
- **WHEN** status runs before lazy initialization
- **THEN** it reports inactive work without opening storage

#### Scenario: Provider error privacy
- **WHEN** a provider error includes a secret and prompt text
- **THEN** status shows only a reason category and safe counters

### Requirement: Session-local maintenance controls
/memory-maintenance pause and resume SHALL be idempotent for automatic work in this session only. Pause SHALL stop new batches and preserve committed progress without disabling live indexing or explicit commands. Resume SHALL obey existing eligibility, leases and budgets. Unknown arguments SHALL show usage without changing state.

#### Scenario: Pause twice
- **WHEN** pause is requested twice during an automatic batch
- **THEN** no further automatic batch starts and live indexing still works

#### Scenario: Resume twice
- **WHEN** a paused session receives two resume requests
- **THEN** at most one eligible job starts per resource

#### Scenario: Unknown action
- **WHEN** an unrecognized action is supplied
- **THEN** usage appears and running work continues

### Requirement: Cross-session maintenance visibility
After activation, /memory-maintenance SHALL distinguish local work from work owned by another session for the same index or memory target. It SHALL report only current safe progress, never present an expired owner as running, and keep pause and resume local.

#### Scenario: Observer pauses locally
- **WHEN** another Pi process is indexing the same history and the observer requests pause
- **THEN** status distinguishes the local pause from remote progress and the other process continues

#### Scenario: Stale progress during takeover
- **WHEN** the old owner's lease expires and a new owner publishes counts
- **THEN** the obsolete counts stop appearing as active and only the new generation supplies progress
