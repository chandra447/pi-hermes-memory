# extension-lifecycle Specification

## Purpose
Defines the extension's startup and shutdown lifecycle, lazy initialization and shared readiness behavior, registered tools, commands and events, skill-root discovery and trust handling, input projection, and lifecycle diagnostics.

## Requirements

### Requirement: Registered tools
The extension SHALL register the tools `memory_add`, `memory_replace`, `memory_remove`, `memory_search`, and `session_search` when it loads; it SHALL register `skill_manage` only when `skillsEnabled` is not `false`; `session_search` SHALL use the SQLite-backed legacy surface by default and the Markdown anchor surface when `sessionSearch.variant` is `anchors`.

#### Scenario: Default tool surface
- **WHEN** the extension loads with default configuration
- **THEN** `memory_add`, `memory_replace`, `memory_remove`, `memory_search`, `session_search`, and `skill_manage` are registered

#### Scenario: Skills disabled removes only the skill tool
- **WHEN** `skillsEnabled` is `false`
- **THEN** `skill_manage` is not registered while the memory and search tools remain available

#### Scenario: Anchor session search variant
- **WHEN** `sessionSearch.variant` is `anchors`
- **THEN** `session_search` is registered for the anchor Markdown request surface instead of the SQLite snippet surface

### Requirement: Registered commands
The extension SHALL register the commands `memory-insights`, `memory-consolidate`, `memory-interview`, `memory-switch-project`, `memory-index-sessions`, `memory-sync-markdown`, `memory-preview-context`, `learn-memory-tool`, and `memory-skills`; it SHALL register `memory-pin` only when standing instructions are enabled (`standingInstructionsEnabled` not `false`).

#### Scenario: Default command surface
- **WHEN** the extension loads with default configuration
- **THEN** all ten commands including `memory-pin` are registered

#### Scenario: Standing instructions disabled removes `/memory-pin`
- **WHEN** `standingInstructionsEnabled` is `false`
- **THEN** `/memory-pin` is not registered while the other commands remain registered

### Requirement: Registered events and shutdown ordering
The extension SHALL register handlers for `session_start`, `before_agent_start`, `message_end`, `tool_result`, and `session_shutdown`, and SHALL register `resources_discover` only when skills are enabled; automatic-learning features SHALL add their own `message_end`, `turn_end`, `session_before_compact`, and `session_shutdown` handlers. The final shutdown handler SHALL close memory only after earlier handlers complete.

#### Scenario: Core lifecycle events are wired
- **WHEN** the extension loads with skills enabled
- **THEN** it registers `session_start`, `before_agent_start`, `message_end`, `tool_result`, `session_shutdown`, and `resources_discover`

#### Scenario: Skills disabled omits resource discovery
- **WHEN** `skillsEnabled` is `false`
- **THEN** a `resources_discover` event produces no contribution from the extension

#### Scenario: Shutdown completes earlier work before closing
- **WHEN** `session_shutdown` is emitted while a first-use project bind or tool execution is in flight
- **THEN** the database close waits for that work to settle and the database is closed exactly once afterward

### Requirement: Memory tool result error marking
The extension SHALL register a `tool_result` handler that returns `{ isError: true }` when the tool name starts with `memory_` and the result's details have `success` exactly `false`; it SHALL return no modification for other tool names or when success is not `false`.

#### Scenario: Failed memory tool result is marked as error
- **WHEN** a tool whose name starts with `memory_` returns details with `success: false`
- **THEN** the `tool_result` handler returns `{ isError: true }`

#### Scenario: Successful or unrelated results are unchanged
- **WHEN** a `memory_*` result has `success: true` or no success flag, or a non-`memory_` tool fails
- **THEN** the `tool_result` handler returns no modification

### Requirement: Skill path discovery
When skills are enabled, the extension SHALL answer `resources_discover` with `{ skillPaths }` containing its own global skills directory (the `skills` subdirectory of the global memory directory) and, when the event working directory resolves to a project, `<AGENT_ROOT>/<projectsMemoryDir>/<project>/skills` with default `projectsMemoryDir` `projects-memory`; outside a project it SHALL contribute only the global skills directory.

#### Scenario: Project working directory contributes both roots
- **WHEN** `resources_discover` runs for a working directory inside a detected project
- **THEN** the returned skill paths are the extension global skills directory followed by the project's home skills directory and the skill context reflects that project name and directory

#### Scenario: Non-project working directory contributes only the global root
- **WHEN** `resources_discover` runs for a directory outside any project, such as the home directory
- **THEN** only the extension's global skills directory is returned and project context is cleared

### Requirement: Project skill write location
The extension SHALL write new project skills to the home project skills directory when `projectSkillsLocation` is `home` (the default), and to `<worktreeTop>/.agents/skills` when it is `repo` inside a Git worktree, anchored at the worktree top even from a subfolder, falling back to the home directory outside Git.

#### Scenario: Repo mode writes at the worktree top
- **WHEN** `projectSkillsLocation` is `repo`, the project is trusted, and a session starts in a repository subfolder
- **THEN** a first skill create writes under `<worktreeTop>/.agents/skills/<slug>/SKILL.md`

#### Scenario: Home mode keeps the home layout
- **WHEN** `projectSkillsLocation` is `home` and the working directory is inside a repository
- **THEN** the write directory is the home project skills directory

#### Scenario: Repo mode outside Git falls back to home
- **WHEN** `projectSkillsLocation` is `repo` and the working directory is not inside a Git worktree
- **THEN** project skills are written in the home project skills directory

### Requirement: Repo skill directory creation and discovery
In repo mode the extension SHALL NOT create `.agents/skills` during discovery or session start, SHALL create it on first successful create, SHALL NOT include the repo root in `skillPaths` because Pi discovers it itself, and SHALL keep the home project skills directory readable for existing skills.

#### Scenario: Discovery does not create the repo root
- **WHEN** `projectSkillsLocation` is `repo` and `resources_discover` runs for a repository
- **THEN** the returned paths include the home project skills directory but not the repo path, and `.agents/skills` does not exist yet

#### Scenario: Home store stays readable while repo mode writes there
- **WHEN** `projectSkillsLocation` is `repo` and a project skill already exists in the home project skills directory
- **THEN** that home skill remains readable alongside the repo write root

#### Scenario: First trusted create creates the repo root from a subfolder
- **WHEN** `projectSkillsLocation` is `repo`, the project is trusted, a session starts in a repository subfolder, and the first project skill is created
- **THEN** discovery reported the home project path and left `.agents/skills` absent, then the create writes under `<worktreeTop>/.agents/skills/<slug>/SKILL.md`

### Requirement: Project trust gates repo skills
In repo mode the extension SHALL derive trust from `ctx.isProjectTrusted()` and treat a missing or non-function probe as untrusted; trust SHALL gate reading and writing the repository skill root without changing contributed `skillPaths`. Untrusted repo skills SHALL be hidden and repo-targeted creates refused without home fallback.

#### Scenario: Untrusted repo hides and refuses repo skills
- **WHEN** a repo contains a skill in `.agents/skills`, the project is reported untrusted (or the trust probe is missing), and repo mode is active
- **THEN** the skill is absent from listing and view, and creating a project skill fails with a not-trusted error with no repo write and no home-store fallback

#### Scenario: Trusted repo exposes repo skills
- **WHEN** the project reports trusted in repo mode
- **THEN** repository skills become visible to listing and viewing and a create succeeds under the repo root

#### Scenario: Trust does not alter contributed paths
- **WHEN** `resources_discover` runs for the same repository with trust true and false
- **THEN** the returned `skillPaths` are identical and never include the repository `.agents/skills` directory

### Requirement: Skills disabled behavior
When `skillsEnabled` is `false`, the extension SHALL not register `skill_manage`, SHALL not register `resources_discover`, SHALL create no global or project skill directories, SHALL omit skill guidance from built-in memory policy text, and SHALL keep existing skill files on disk and `/memory-skills` available.

#### Scenario: Disabled skills leave no skill footprint
- **WHEN** the extension starts with `skillsEnabled` false
- **THEN** `skill_manage` is absent, `resources_discover` produces no contribution, no skill directories are created, the injected policy has no skill guidance, and the memory tools still work

### Requirement: Storage root resolution
`<AGENT_ROOT>` SHALL be `PI_CODING_AGENT_DIR` when set, otherwise `~/.pi/agent`. Global storage SHALL be `<AGENT_ROOT>/pi-hermes-memory` when `memoryDir` is unset or resolves to legacy `<AGENT_ROOT>/memory`, and a custom `memoryDir` SHALL be used directly without waiting for legacy migration. Project storage SHALL be `<AGENT_ROOT>/<projectsMemoryDir>/<project>` with default `projects-memory`.

#### Scenario: Legacy or unset root maps to the default storage
- **WHEN** `memoryDir` is unset or set to `<AGENT_ROOT>/memory`
- **THEN** global memory, standing instructions, skills, and `sessions.db` use `<AGENT_ROOT>/pi-hermes-memory` and legacy migration paths are enabled

#### Scenario: Custom root works immediately
- **WHEN** `memoryDir` is set to a custom directory
- **THEN** memory operations use that directory and do not wait for a nonexistent legacy migration; a search triggers initialization and creates `sessions.db` there

#### Scenario: Agent root follows the environment override
- **WHEN** `PI_CODING_AGENT_DIR` is set to a directory
- **THEN** the agent root and project storage are resolved under that directory

### Requirement: Eager startup behavior
When lazy initialization is inactive, `session_start` SHALL load standing instructions before memory initialization, initialize memory before returning, refresh project skill context, and migrate and discover skills when enabled. Initialization SHALL synchronize and migrate storage, load the global store, and bind and load project memory from the session working directory. A migration or backfill failure is non-fatal; a store load failure fails initialization.

#### Scenario: Eager session start loads global and project memory
- **WHEN** lazy initialization is disabled and a session starts in a project directory
- **THEN** session start completes with two store loads (global and project), the session index database exists, and project memory reflects the session directory rather than the launch directory

#### Scenario: Eager initialization failure stops later session-start steps
- **WHEN** standing instructions load but memory initialization fails during eager `session_start`
- **THEN** session start rejects after standing instructions are loaded, project skill context refresh and skill migration/discovery do not run, while the standing-instructions block remains injectable and `resources_discover` still answers

### Requirement: Startup maintenance after persistence synchronization
After persistence synchronization succeeds (eager startup or lazy first use), the extension SHALL prune ephemeral review sessions, apply session retention only when `sessionRetentionDays` is positive, run recovery maintenance, start an overflow sweep, and schedule session backfill; cleanup failures SHALL be logged without failing startup. On synchronization failure, eager startup skips these steps, while lazy first use fails and retries later.

#### Scenario: Successful synchronization runs startup maintenance
- **WHEN** eager startup completes persistence synchronization with `sessionRetentionDays` positive
- **THEN** ephemeral review sessions are pruned, old sessions are pruned, recovery maintenance runs, an overflow sweep starts, session backfill is scheduled, and the session index database is available

#### Scenario: Retention is disabled at zero days
- **WHEN** eager startup completes persistence synchronization with `sessionRetentionDays` equal to 0 (the default)
- **THEN** no old-session retention pruning runs while the other maintenance and backfill steps still run

#### Scenario: Synchronization failure skips maintenance but not startup
- **WHEN** persistence synchronization fails during eager startup
- **THEN** startup continues with the store loads, no ephemeral cleanup, retention pruning, recovery maintenance, overflow sweep, or session backfill is scheduled, and no error is thrown for the synchronization failure

#### Scenario: Lazy synchronization failure rejects first use and retries later
- **WHEN** persistence synchronization fails during lazy first-use initialization
- **THEN** the operation rejects, no maintenance or backfill is scheduled, and a later operation retries initialization

#### Scenario: Maintenance failures do not block startup
- **WHEN** ephemeral cleanup, retention pruning, recovery maintenance, or overflow sweep reports an error
- **THEN** the error is logged and startup continues

### Requirement: Lazy initialization activation
Lazy initialization SHALL be active only when `lazyInitialization` is `true` and `memoryMode` is `policy-only`; otherwise startup SHALL be eager. In lazy mode extension loading and `session_start` SHALL NOT load ordinary memory, open or create the session index database, migrate legacy memory, or run maintenance, while standing instructions and skill discovery remain available.

#### Scenario: Lazy startup stays database-free
- **WHEN** `lazyInitialization` is `true`, `memoryMode` is `policy-only`, and a session starts
- **THEN** skill paths and the standing block are available, the prompt contains policy and standing text but no stored memory blocks, and no memory load or session database creation occurs

#### Scenario: Lazy mode ignores generic session activity
- **WHEN** a lazy session handles an ordinary user message, a turn end, resource discovery, `/memory-preview-context`, `/memory-switch-project`, and a cold shutdown without a memory operation
- **THEN** no memory store loads, no database opens, and `sessions.db` is not created

#### Scenario: Legacy-inject ignores the lazy flag
- **WHEN** `lazyInitialization` is `true` but `memoryMode` is `legacy-inject`
- **THEN** startup performs eager loading, opens the session index database, and injects the frozen legacy memory blocks

#### Scenario: Legacy memory migrates on first use in lazy mode
- **WHEN** a legacy memory file exists and lazy mode first performs a memory search
- **THEN** legacy data is migrated on that first use and the search returns the migrated entry

#### Scenario: Legacy pins and skill discovery survive lazy memory errors
- **WHEN** a lazy session starts with pinned rules only in the legacy storage root and the memory database is unavailable
- **THEN** session start succeeds, `resources_discover` returns the global and project skill paths, the standing-instructions block appears in prompts before and after a memory search rejects with the database error

### Requirement: Shared first-use initialization
The first memory-dependent tool or command in lazy mode SHALL initialize memory once, load global and project stores, and schedule history backfill without waiting for it; concurrent callers SHALL share initialization, failures SHALL be retried, and a failed project bind SHALL be cleared for retry or project switching.

#### Scenario: Concurrent search and write share one load
- **WHEN** two `memory_search` calls and one project-targeted `memory_add` call run concurrently as the first operations in a lazy session
- **THEN** the global and project stores are each loaded once, the initial search reports the entries from both scopes, the add succeeds, and a later search reflects the new entry without another load

#### Scenario: Transient load failure retries
- **WHEN** the first lazy memory load fails with a read error
- **THEN** the first operation rejects with that error and the next operation retries and succeeds

#### Scenario: Project bind failure clears and rebinds
- **WHEN** a lazy project load fails, the working directory then changes to a non-project directory, and later changes back to the project
- **THEN** the non-project search succeeds without project memory, a project-targeted add reports project memory unavailable, and switching back reloads the project store

### Requirement: Project bind overflow sweep
When the extension binds a newly created project store during eager startup or lazy first use, it SHALL start an asynchronous overflow consolidation sweep for that store without blocking the session or operation; sweep notes SHALL be logged and sweep failures SHALL be ignored.

#### Scenario: Newly bound project starts an overflow sweep
- **WHEN** a new project store is bound for the session working directory
- **THEN** an overflow sweep runs once for that project store asynchronously, failures do not fail the bind, and any sweep notes are logged

### Requirement: Guarded operations and readiness
Tools and commands that depend on memory storage SHALL wait for shared initialization and per-call project preparation before running while preserving metadata and invocation context; callers cancelled through `AbortSignal` SHALL reject without running their body and without cancelling shared initialization. Operations SHALL reject after shutdown.

#### Scenario: Tool and command wait for preparation
- **WHEN** a guarded tool is executed and a guarded command is handled in the first lazy use
- **THEN** shared initialization and preparation complete before each body runs, metadata is unchanged, and the original context reaches both bodies

#### Scenario: Cancelled caller does not cancel siblings
- **WHEN** two tools wait on the same initialization and the first caller's signal aborts while the second has no signal
- **THEN** the first rejects without running its body, the shared initialization still completes, and the second runs exactly once

#### Scenario: First use is not ready before prepare finishes
- **WHEN** the first initialization is still binding the project or joining backfill and shutdown begins
- **THEN** readiness stays false until preparation completes, waiting callers reject with shut down, and close resolves only after preparation finishes

#### Scenario: Memory-dependent entry points are guarded
- **WHEN** the memory write tools, `memory_search`, legacy `session_search`, `/memory-insights`, `/memory-consolidate`, `/memory-interview`, `/memory-sync-markdown`, `/memory-index-sessions`, or eager `/memory-preview-context` run
- **THEN** each waits for shared initialization and per-call preparation before its body executes

### Requirement: Unguarded entry points
The extension SHALL register `skill_manage`, anchor-mode `session_search`, `/memory-skills`, `/memory-switch-project`, `/learn-memory-tool`, `/memory-pin`, and lazy-mode `/memory-preview-context` without memory-initialization gating, so they run without loading memory; `/memory-preview-context` SHALL be gated in eager mode.

#### Scenario: Unguarded surface runs without memory initialization
- **WHEN** a lazy session invokes `/memory-preview-context`, `/memory-switch-project`, `/memory-pin`, `/memory-skills`, `/learn-memory-tool`, anchor-mode `session_search`, or `skill_manage` without having initialized memory
- **THEN** the invocation completes without a memory store load or session index database open

### Requirement: Lazy automatic-learning activation
In lazy mode background review, correction detection, and session flush SHALL keep their normal triggers and initialize memory only when an operation is due; ordinary messages, turns, reloads, and non-qualifying flushes SHALL NOT initialize memory. An initialization failure SHALL block flushes and let pending corrections retry without consuming the rate limit.

#### Scenario: Background review initializes only when due
- **WHEN** a lazy session receives turns below the review threshold and then reaches the review threshold
- **THEN** no initialization occurs on the early turns and exactly one initialization occurs before the review runs

#### Scenario: Correction capture initializes before saving
- **WHEN** a lazy session receives an ordinary message and then a user correction on a later turn
- **THEN** the ordinary message does not initialize memory and the correction initializes memory before the correction is saved

#### Scenario: Flush honors thresholds and initialization errors
- **WHEN** a lazy session has too few turns for flush, reloads, or hits a flush threshold after initialization fails
- **THEN** non-qualifying and reload paths do not initialize, and a qualifying flush with a failing initialization invokes no review or save operation

#### Scenario: Correction retries after transient initialization failure
- **WHEN** a detected correction's first initialization attempt fails and a later turn arrives
- **THEN** initialization is attempted again and the earlier correction is saved on that later turn

### Requirement: Lazy session-history and shutdown behavior
In lazy mode live session indexing SHALL be skipped until memory initialization is ready and JSONL SHALL remain the history source. The first legacy `session_search` SHALL search committed history without waiting for backfill, anchor search SHALL read JSONL without the database, and shutdown SHALL index an activated session and close storage after bounded waits while leaving an unused session database-free.

#### Scenario: First SQLite search backfills history
- **WHEN** JSONL session history exists and a lazy session runs its first legacy `session_search`
- **THEN** the search can return before indexing finishes with an incomplete coverage notice

#### Scenario: Large scheduled batch completes before search
- **WHEN** all forty scheduled sessions finish indexing before the first lazy query reads committed rows
- **THEN** the query can find matches across all forty sessions without an incomplete coverage notice

#### Scenario: Large scheduled batch continues after search
- **WHEN** forty multi-message history files exist and a lazy session runs its first legacy `session_search`
- **THEN** a blocked backfill does not hold the search open and all forty sessions and their one thousand messages become searchable after completion

#### Scenario: Anchor search does not touch the database
- **WHEN** `sessionSearch.variant` is `anchors` and a lazy session runs `session_search` with a Markdown request
- **THEN** matching anchors are returned and `sessions.db` is not created

#### Scenario: Cold lazy shutdown leaves JSONL untouched
- **WHEN** a lazy session starts and shuts down without any memory operation
- **THEN** the session JSONL file remains unchanged and `sessions.db` is not created

#### Scenario: Activated shutdown indexes and closes after bounded waits
- **WHEN** a lazy session has initialized and receives `session_shutdown`
- **THEN** the current session file is indexed, scheduled backfill and live indexing are each waited for up to 5 seconds, and the database closes afterward; a lazy shutdown before initialization closes without indexing the session file

### Requirement: Shutdown joins in-flight work
Closing the memory lifecycle SHALL prevent new operations, wait for in-flight initialization, project binding, backfill joining, preparation, and tool or command bodies to settle, and then close the database exactly once; subsequent operations SHALL reject with `Memory session has shut down`, and an in-flight first-use operation SHALL reject once shutdown begins without the database being reopened underneath it.

#### Scenario: Shutdown joins an in-flight tool
- **WHEN** a tool body is executing when shutdown is requested
- **THEN** close waits for the body to finish, a new operation during the wait rejects with shut down, and the finished tool returns its result before close completes

#### Scenario: Shutdown joins a first-use project bind without reopening
- **WHEN** the first lazy search is waiting on project loading and shutdown is requested
- **THEN** the search rejects with shut down, the database closes only after the load releases, and later database access reports the session has shut down

### Requirement: User message projection
The extension SHALL treat native `user` messages as user input and `custom` messages as user input only when their `customType` is listed in `userMessageCustomTypes` (default empty), projecting only model-visible user text. The same projection SHALL apply to learning triggers and session indexing, and changing the list SHALL reconcile existing indexes.

#### Scenario: Only designated custom messages become user text
- **WHEN** a session contains ordinary user messages, a custom message whose `customType` is enabled with text and image content plus metadata, a custom message of another type, and a non-message custom entry
- **THEN** disk and live projections contain the ordinary message and only the enabled custom message's text, and searching finds that text but not its metadata, image payload, or the other custom message

#### Scenario: Enabling and disabling custom types reconciles the index
- **WHEN** `userMessageCustomTypes` changes from empty to including a type, back to empty, and back again
- **THEN** each change marks reindexing needed, the indexed searchable text follows the current type list, and default projection is unchanged

### Requirement: Lifecycle timing diagnostics
When `PI_TIMING` equals `1` (or timing is explicitly enabled), the extension SHALL log each measured lifecycle operation to stderr as `[pi-hermes-memory timing] <label>: <duration>ms` with a non-negative rounded millisecond duration; when disabled it SHALL be silent and not read the clock. Timing SHALL preserve results and errors, and logging failures SHALL not affect behavior.

#### Scenario: Disabled timing avoids the clock
- **WHEN** a measured operation runs with timing disabled
- **THEN** its result is returned, no timing line is logged, and the clock is not consulted

#### Scenario: Enabled timing logs labeled durations
- **WHEN** `PI_TIMING=1` and sync and async lifecycle operations run
- **THEN** each logs `[pi-hermes-memory timing] <label>: <duration>ms` with the expected label

#### Scenario: Lifecycle timing labels identify phases
- **WHEN** measured startup, shutdown, and flush operations run
- **THEN** their labels include `memory-init.persistence-sync`, `memory-init.load`, `session-start.persistence-sync`, `session-start.load`, `database.open`, `database.quick-check`, `database.checkpoint`, `session-backfill.check`, `session-backfill.callback`, `live-index.callback`, `shutdown.active-index`, `shutdown.index-waits`, `shutdown.database-close`, and `shutdown.flush`

#### Scenario: Errors propagate with timing
- **WHEN** a measured operation throws synchronously or rejects
- **THEN** the same error propagates after its duration line is recorded

### Requirement: Memory maintenance child invocations
When a memory maintenance child process is spawned, it SHALL run without a session and without loading other extensions, SHALL be limited to the write tools `memory_add`, `memory_replace`, and `memory_remove`, SHALL exclude `mcp__*` tools, and SHALL forward `llmThinkingOverride` including `max` as `--thinking max`; direct in-process completions SHALL forward the same `max` value as their reasoning option.

#### Scenario: Max thinking override is forwarded
- **WHEN** `llmThinkingOverride` is `max` and maintenance runs through a direct completion or a spawned child
- **THEN** the direct completion receives reasoning `max`, and the child arguments include `--thinking max` with the write-tool allowlist and `--exclude-tools mcp__*`

### Requirement: Session-owned background work and locks
The extension SHALL cancel outstanding overflow sweeps on shutdown and release idle lock database handles when the last session using them ends. Shutdown SHALL preserve other sessions' active leases.

#### Scenario: Two sessions share a directory
- **WHEN** one session shuts down while another holds a mutation lease
- **THEN** the second session can release its lease and acquire another

#### Scenario: Shutdown during an overflow sweep
- **WHEN** a sweep is still running at shutdown
- **THEN** the extension requests cancellation and bounds its wait for cleanup

### Requirement: Private storage operation timing

When `PI_TIMING` is set to `1`, the extension SHALL report the duration of each guarded memory mutation, memory search and SQLite session search including readiness. Storage timing lines SHALL contain only the fixed prefix, an allowlisted operation, success or failure and elapsed milliseconds. Timing SHALL preserve the original result or exception.

#### Scenario: Guarded operation completes
- **WHEN** timing is enabled at invocation of `memory_add`, `memory_remove`, `memory_replace`, `memory_search` or guarded `session_search`
- **THEN** the label is `storage.<tool>.failure` for a rejection or `details.success === false`, and `storage.<tool>.success` otherwise, including any wait for initialization

#### Scenario: Logging fails
- **WHEN** the stderr logger throws
- **THEN** the original tool result or rejection reaches the caller unchanged

#### Scenario: Rejected operation with private data
- **WHEN** a guarded write rejects with a message containing memory content
- **THEN** the failure timing omits the message and arguments and the original exception reaches the caller

#### Scenario: Timing disabled
- **WHEN** an ordinary search runs with timing disabled
- **THEN** no operation timing line is emitted and the timing code reads no clock

### Requirement: Database integrity scan worker lifecycle
A database integrity scan worker SHALL be created only after the first file-backed database open and only while `quickCheckOnOpen` is enabled for that open; extension load and lazy startup SHALL create no worker. Close and session shutdown SHALL terminate active scan workers and SHALL not leave a worker keeping the process alive.

#### Scenario: Lazy startup opens no database or scan worker
- **WHEN** the extension loads and a session starts in lazy mode without database access
- **THEN** no database file opens and no scan worker is created until the first guarded database call

#### Scenario: Shutdown stops a running integrity scan
- **WHEN** a session shuts down while the startup scan is running
- **THEN** shutdown closes the database without a closed-database error and terminates the scan worker

#### Scenario: Closed database does not hold the process open
- **WHEN** a process opens a database, calls close while a scan is pending, and has no other work
- **THEN** the process exits promptly without waiting for the scan to finish

### Requirement: Storage benchmark command and isolation
The repository SHALL provide a development-only storage benchmark runnable from a checkout with Node and tsx. It SHALL default to a quick profile for routine and CI runs, support an opt-in full profile with larger fixtures, and support a plan mode that reports fixture counts without running. It SHALL use only a disposable OS temp directory as its agent root, leave the real agent root untouched, and remove the disposable directory on success and failure exits.

#### Scenario: Default quick profile runs isolated
- **WHEN** the benchmark runs with no arguments
- **THEN** it uses the quick profile, exits 0, prints one JSON object, and leaves no disposable temp directory behind

#### Scenario: Full profile plan uses larger fixtures
- **WHEN** the benchmark runs in plan mode with the full profile option
- **THEN** its planned fixture and operation counts are larger than the quick profile and its output identifies the full profile

#### Scenario: Invalid options fail before fixture creation
- **WHEN** an unknown profile, unknown option, or malformed budget file is supplied
- **THEN** the benchmark exits 2, prints a JSON failure, and creates no temp fixture directory

### Requirement: Storage benchmark metrics and content safety
The benchmark SHALL measure memory read, write and search, session search, concurrent writers, session ingestion, storage shutdown, recoverable and unrecoverable corruption recovery, contention event-loop delay, live indexing elapsed time and event-loop max gap under an external writer lock, and RSS. Output SHALL report counts, durations, throughput or latency percentiles, and byte sizes only, never stored memory or session content; existing timing diagnostics SHALL stay label-only.

#### Scenario: Quick profile reports every storage surface
- **WHEN** the quick profile completes
- **THEN** its metrics include write, read, memory search, session search, concurrent writers, session ingestion, shutdown, live indexing elapsed time and event-loop max gap, both recovery strategies, contention event-loop delay with percentiles, and RSS baseline, peak and delta

#### Scenario: Stored content never appears in output
- **WHEN** fixtures embed a unique content sentinel in every stored memory and message
- **THEN** stdout and stderr contain neither stored memory text nor session message text, and no sentinel appears

#### Scenario: Existing timing diagnostics stay label-only
- **WHEN** the benchmark runs with PI_TIMING enabled
- **THEN** stderr contains existing lifecycle timing lines for storage open and checkpoint, no fixture content appears, and stdout remains one parseable JSON object

### Requirement: Storage benchmark correctness checks
A benchmark run SHALL verify row and message counts, search hits, idempotent session re-ingestion, concurrent writes with zero busy failures, WAL truncation and reopened counts, recovery strategies and recovered rows, contended write, default live indexing under an external writer lock with expected messages, zero errors and finite elapsed and max-gap values, and finite non-negative latency, delay and RSS values. Durations SHALL be reported, not compared; any failed check SHALL fail the run.

#### Scenario: Write, read, and search counts are checked
- **WHEN** memory writes, reads and searches complete
- **THEN** stored row count, read result count, search hit count and latency samples match the fixture expectations

#### Scenario: Concurrent writers finish without busy failures
- **WHEN** multiple writer child processes write to one database
- **THEN** every expected write is stored, all children succeed, and reported busy failures are zero

#### Scenario: Session ingestion is idempotent on second pass
- **WHEN** synthetic session files are indexed twice
- **THEN** the first pass stores the expected message count and the second pass skips every unchanged file without adding messages

#### Scenario: Shutdown truncates WAL and reopens intact
- **WHEN** a database with uncheckpointed writes closes and reopens
- **THEN** the recorded WAL size before close is non-zero, after close is zero, and reopened row counts match

#### Scenario: Recovery reports strategies and recovered rows
- **WHEN** a recoverable corrupt index page and an unrecoverable database file are opened
- **THEN** recovery reports rebuilt and recreated-empty strategies with expected recovered row counts and quarantined backups

#### Scenario: Contention write succeeds and delay is reported
- **WHEN** a child holds a short immediate write transaction while the parent writes
- **THEN** the parent write waits and succeeds, and event-loop delay reports finite non-negative baseline and contended percentiles without a delta threshold

#### Scenario: Live indexing completes during an external writer hold
- **WHEN** a short external writer hold is active while the default live session index scheduler is used and awaited
- **THEN** live indexing completes, stores the expected messages, reports zero errors, and reports elapsed time and maximum event-loop gap separately

#### Scenario: RSS and latency samples are reported
- **WHEN** all phases complete
- **THEN** RSS baseline, peak and delta are finite non-negative bytes and every latency percentile is finite and non-negative

### Requirement: Storage benchmark guardrails and failure reporting
The benchmark SHALL print one JSON object to stdout and exit 0 only when all correctness checks and configured budgets pass. An optional budget file SHALL map dot paths under metrics to non-negative finite maximum values, and any observed value above its maximum SHALL fail the run naming the metric, budget and observed value. Any usage, setup, check, budget or cleanup failure SHALL exit 2 with a JSON failure and SHALL still remove any temp root it created.

#### Scenario: Budget breach fails with details
- **WHEN** a budget gives a maximum below the observed metric value
- **THEN** the benchmark exits 2, outputs a budget failure naming the metric, budget and observed value, and removes the temp root

#### Scenario: Unknown budget metric fails
- **WHEN** a budget file maps a metric path that does not exist in the output
- **THEN** the benchmark exits 2, outputs a budget failure naming that path, and removes the temp root

#### Scenario: Passing run exits zero
- **WHEN** every correctness check and configured budget passes
- **THEN** the benchmark exits 0 and prints one JSON object with ok true and no failures

### Requirement: Hosts without a separate terminal UI package
The extension SHALL load and register its tools, commands, and events on hosts that provide only the extension API and no separate terminal UI package, and its package metadata SHALL declare no runtime or peer dependency on one. Tool result views SHALL render as plain text rows for any viewport width.

#### Scenario: Extension package has no runtime terminal UI dependency
- **WHEN** the package manifest is inspected
- **THEN** it declares no runtime or peer dependency on a separate terminal UI package

#### Scenario: Expanded results render as padded rows
- **WHEN** an expanded tool result contains wide characters and ANSI styling at a narrow width
- **THEN** every rendered row is padded to the viewport width and wide characters are never split

#### Scenario: Expanded styling keeps the card background
- **WHEN** an expanded tool result resets ANSI styling between lines
- **THEN** the tool-card background stays active across every rendered row

### Requirement: Transient maintenance progress
Only active local work SHALL occupy the maintenance footer slot. Completion, failure, deferral, cancellation and pause SHALL clear that work immediately without erasing concurrent local progress. Diagnostics SHALL remain available through /memory-maintenance. Hosts without a status line SHALL receive at most one progress notice per run.

#### Scenario: Concurrent resume without sticky diagnostics
- **WHEN** another process owns a sweep and local indexing finishes
- **THEN** neither remote contention nor a completion message remains in the footer

#### Scenario: Local failure while indexing
- **WHEN** consolidation fails while a local import is still active
- **THEN** only indexing remains in the footer and the command shows the consolidation failure

### Requirement: Maintenance command lifecycle
The extension SHALL register memory-maintenance once per extension and clear local progress displays and subscriptions on shutdown or replacement. Missing UI support SHALL NOT prevent background work.

#### Scenario: Reload while active
- **WHEN** the session is replaced during discovery
- **THEN** the old session cannot update the new status line

#### Scenario: Headless operation
- **WHEN** no status line is available
- **THEN** work continues without UI errors and command output remains available through the notification fallback
