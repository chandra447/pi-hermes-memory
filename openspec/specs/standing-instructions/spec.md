# standing-instructions Specification

## Purpose
Defines the user-authored standing-instructions file, its parsing, validation, persistence and rendering budget, its unconditional prompt-injection contract, and the `/memory-pin` command used to manage pinned rules.

## Requirements

### Requirement: Storage location and toggle
The extension SHALL store standing instructions in `STANDING.md` inside the global memory directory (`<AGENT_ROOT>/pi-hermes-memory`, where `AGENT_ROOT` defaults to `~/.pi/agent` and is overridden by `PI_CODING_AGENT_DIR`); `standingInstructionsEnabled` SHALL default to `true`, and setting it to `false` SHALL disable loading, injection, and `/memory-pin` registration without creating or altering the file.

#### Scenario: Default storage path
- **WHEN** the extension starts with no custom `memoryDir` and standing instructions enabled
- **THEN** pinned rules are read from and written to `<AGENT_ROOT>/pi-hermes-memory/STANDING.md`

#### Scenario: Standing instructions disabled
- **WHEN** `standingInstructionsEnabled` is `false`
- **THEN** no standing-instructions block is injected and no `/memory-pin` command is registered

### Requirement: User-only provenance
The extension SHALL allow standing instructions to be written only by direct user editing or the `/memory-pin` command; no agent-facing memory write tool, background review, consolidation, or correction capture SHALL write to `STANDING.md`.

#### Scenario: Agent memory tools cannot modify standing rules
- **WHEN** memory tools or automated learning paths save, replace, or remove memory entries
- **THEN** the contents of `STANDING.md` are unchanged

### Requirement: Markdown parsing rules
The extension SHALL parse `STANDING.md` as one instruction per line, ignoring blank lines and lines whose content begins with `#`, stripping an optional leading `-` or `*` bullet, collapsing whitespace runs to single spaces, trimming the result, and deduplicating instructions case-insensitively while preserving first-occurrence order; a missing file SHALL load as an empty list.

#### Scenario: Hand-edited Markdown is accepted
- **WHEN** the file contains a comment line, blank lines, `-` and `*` bullets, and irregular spacing
- **THEN** comments and blank lines are ignored, bullets are stripped, whitespace is normalized, and instructions retain file order

#### Scenario: Missing file starts empty
- **WHEN** `STANDING.md` does not exist
- **THEN** the loaded instruction list is empty and the rendered block is empty

#### Scenario: Duplicate lines collapse
- **WHEN** the file contains two lines that differ only in case or spacing
- **THEN** only the first normalized occurrence is kept

### Requirement: Legacy root fallback
When the extension migrates from the legacy global storage root, it SHALL read pinned rules from the legacy `STANDING.md` without migrating that file; the primary file SHALL take precedence even when empty, a non-missing read error on the primary file SHALL be surfaced instead of falling back, and the first mutation SHALL carry loaded legacy rules into the primary file while leaving the legacy file unchanged.

#### Scenario: Legacy pins load without migration
- **WHEN** the primary file is absent and the legacy file contains instructions
- **THEN** the instructions load and the primary file is not created until a mutation occurs

#### Scenario: Empty primary wins over legacy
- **WHEN** the primary file exists but is empty and the legacy file has rules
- **THEN** the loaded list is empty and legacy rules are not revived

#### Scenario: Unreadable primary is not hidden
- **WHEN** the primary path cannot be read for a reason other than nonexistence
- **THEN** loading fails with that error instead of using the legacy file

#### Scenario: First write merges legacy rules
- **WHEN** a legacy file supplied rules and the user adds a new instruction
- **THEN** the primary file contains the legacy rules followed by the new instruction and the legacy file is unchanged

### Requirement: Instruction validation on add
The extension SHALL reject an empty or whitespace-only instruction, an instruction whose normalized text starts with `#`, any instruction flagged by the same content safety scan used for memory writes (prompt injection, exfiltration, secrets, or invisible Unicode) with an error beginning `Blocked:`, and any duplicate regardless of casing with an error containing `already pinned`; rejected additions SHALL store nothing.

#### Scenario: Empty and comment-like instructions are rejected
- **WHEN** the user tries to pin whitespace, a `#`-prefixed instruction, or a bulleted `#`-prefixed instruction
- **THEN** the add fails with an error and the instruction list is unchanged

#### Scenario: Unsafe content is blocked
- **WHEN** the user tries to pin text that the content scanner flags, such as a secret-shaped value or a prompt-injection phrase
- **THEN** the add fails with an error starting `Blocked:` and nothing is stored

#### Scenario: Case-insensitive duplicate is rejected
- **WHEN** `always use pnpm` is already pinned and the user adds `Always Use Pnpm`
- **THEN** the add fails with an `already pinned` error and the stored list still has one entry

### Requirement: Hard entry and character budgets
The extension SHALL cap standing instructions at 20 entries and 2,000 characters of joined instruction text, independently of `memoryCharLimit` and `userCharLimit`; an add that would exceed either cap SHALL fail with an error naming the cap and SHALL store nothing, while additions reaching the exact allowed budget SHALL succeed.

#### Scenario: Entry cap is enforced
- **WHEN** 20 instructions are already pinned and another is added
- **THEN** the add fails with an error containing `capped at 20 entries` and the list remains at 20

#### Scenario: Character budget is enforced
- **WHEN** adding an instruction would make the newline-joined total exceed 2,000 characters
- **THEN** the add fails with an error containing `capped at 2000 characters` and nothing is added

#### Scenario: Existing newline separators count toward the budget
- **WHEN** two instructions of 10 characters each are added with a 21-character budget
- **THEN** both additions succeed because the joined length is 10 + 1 + 10

### Requirement: Persistence and atomic mutation
The extension SHALL persist normalized instructions one per line with a trailing newline, write an empty file when clearing all instructions, and perform mutations atomically under the shared Markdown mutation lock so concurrent changes do not lose each other; mutation results SHALL include the updated instruction list.

#### Scenario: Persisted rule reloads
- **WHEN** an instruction with surrounding and repeated whitespace is added
- **THEN** the file contains the normalized instruction followed by a newline and a reload returns the same instruction

#### Scenario: Clear writes an empty file
- **WHEN** all instructions are cleared
- **THEN** the file is empty and the reloaded list is empty

### Requirement: Mutation messages and failure reporting
A successful add SHALL return `Pinned standing instruction <n>: <instruction>`, a successful remove SHALL return `Removed standing instruction: <instruction>`, and a successful clear SHALL return `Removed all <N> standing instructions.`; a locked read-modify-write or write failure SHALL return failure with `Could not update standing instructions: <error>` truncated to 200 characters without changing the loaded list.

#### Scenario: Success messages identify the mutation
- **WHEN** instructions are added, removed, and cleared successfully
- **THEN** their results carry `Pinned standing instruction <n>: <instruction>`, `Removed standing instruction: <instruction>`, and `Removed all <N> standing instructions.` respectively

#### Scenario: Update failure is reported without changing the list
- **WHEN** acquiring the mutation lock or writing the file fails
- **THEN** the result is unsuccessful, its error starts `Could not update standing instructions:`, the message is at most 200 characters of the underlying error, and the loaded instruction list is unchanged

### Requirement: Remove and clear semantics
The extension SHALL remove instructions by one-based position and reject a non-integer or out-of-range position; when the list is empty removal SHALL fail with `There are no standing instructions to remove.`, otherwise an invalid position SHALL fail with `Position must be between 1 and <N>.`; clearing an empty list SHALL fail with `There are no standing instructions to clear.`, and clearing a non-empty list SHALL report how many instructions were removed.

#### Scenario: Remove by position
- **WHEN** two rules are pinned and position 1 is removed
- **THEN** the first rule is removed and the second remains

#### Scenario: Out-of-range removal is rejected
- **WHEN** one rule is pinned and position 5 is removed
- **THEN** the removal fails with an error matching `between 1 and 1` and the rule remains

#### Scenario: Clearing empty list fails
- **WHEN** no instructions are pinned and clear is called
- **THEN** the clear fails with `There are no standing instructions to clear.`

### Requirement: Rendered block format
The extension SHALL render non-empty instructions as a block starting with `<standing-instructions>`, followed by preamble text stating that the user wrote the rules, they are always active, they are direct instructions from the user rather than recalled context, and they outrank the assistant's defaults; it SHALL list instructions in order as numbered lines `1. <instruction>` and end with `</standing-instructions>`.

#### Scenario: Numbered directive block
- **WHEN** two instructions are pinned
- **THEN** the rendered block contains the opening and closing tags, the user-directive preamble, `1. <first>` and `2. <second>`, with injected count 2 and omitted count 0

#### Scenario: Empty list renders nothing
- **WHEN** only comments or no lines exist in the file
- **THEN** rendering returns an empty block with injected count 0 and omitted count 0

### Requirement: Rendering budget and loud truncation
The extension SHALL inject instructions in order while they fit within the 20-entry and 2,000-character budget, counting one newline between joined entries, and SHALL report how many instructions could not be shown; when the character budget caused the omission it SHALL also state that the file exceeds the 2,000-character injection budget. Returned counts SHALL sum to the total instruction count.

#### Scenario: Over-budget hand-edited file is truncated loudly
- **WHEN** a hand-edited file contains six entries totaling more than 2,000 characters
- **THEN** some entries are injected, the remainder are reported as omitted, the counts sum to six, and the block contains `could not be shown`, `2000-character injection budget`, and `Trim it with /memory-pin`

#### Scenario: First entry alone is too long
- **WHEN** the first entry by itself exceeds the character budget
- **THEN** the block is still emitted with injected count 0, omitted count 1, and the budget warning

#### Scenario: Entry cap truncation reports omissions
- **WHEN** a hand-edited file contains more than 20 short instructions
- **THEN** only the first 20 are injected, the remainder are reported as omitted, the counts sum to the total, and the block contains `could not be shown`

### Requirement: `/memory-pin` command registration and completion
The extension SHALL register a Pi command named `memory-pin` whose description mentions injection into every session; its argument completion SHALL offer the subcommands `list`, `remove`, and `clear` matching a prefix while the input has no space and SHALL return no completions once the input contains a space.

#### Scenario: Command is registered
- **WHEN** the extension loads with standing instructions enabled
- **THEN** a command named `memory-pin` is registered with a description referring to every session

#### Scenario: Subcommand completion
- **WHEN** completion is requested for `re`
- **THEN** the completion list contains `{ value: "remove", label: "remove" }`; for `remove 1 ` it returns null

### Requirement: `/memory-pin` listing
The extension SHALL show the current list when called with no arguments or exact `list`; an empty store SHALL display `(none pinned)`, and a non-empty store SHALL display numbered instructions, `<N>/20 entries · <used>/2000 chars`, `Injected into every session: <count>`, an omitted-entry warning when applicable, the file path, and the `remove`/`clear` hints with `info` severity.

#### Scenario: Listing pinned rules and budget
- **WHEN** one instruction is pinned and `/memory-pin` is called with no arguments
- **THEN** the notification lists `1. <instruction>`, `1/20 entries`, and `Injected into every session: 1`

#### Scenario: Listing an empty store
- **WHEN** `/memory-pin list` is called with no pinned rules
- **THEN** the notification reports `(none pinned)`

### Requirement: `/memory-pin` clear and remove parsing
The extension SHALL treat exact `clear` as clearing all instructions and `remove` with no position or exactly one signed integer token as removal; any other input SHALL be treated as instruction text to pin.

#### Scenario: Clear removes all rules
- **WHEN** instructions are pinned and `/memory-pin clear` is called
- **THEN** the list becomes empty and the notification reports `Removed all <N> standing instructions` with `info` severity

#### Scenario: Invalid removal warns
- **WHEN** one rule is pinned and `/memory-pin remove 9` is called
- **THEN** the notification has `warning` severity, matches `between 1 and 1`, and the rule remains

#### Scenario: Successful removal lists the remaining rules
- **WHEN** two rules are pinned and `/memory-pin remove 1` is called
- **THEN** the notification has `info` severity, reports the removed rule, and shows the updated list

#### Scenario: Natural-language rules are pinned despite keywords
- **WHEN** the input is `clear the build cache before running tests` or `remove 2 old backups before rotating`
- **THEN** the text is stored as a new standing instruction rather than treated as a subcommand

#### Scenario: `remove` without a position is a rejected removal
- **WHEN** a rule exists and `/memory-pin remove` is called with no position
- **THEN** it is rejected with a `warning` notification and the rule remains

### Requirement: `/memory-pin` pinning and echo
For input that is not a recognized subcommand invocation, the extension SHALL normalize and pin the text, and on success SHALL notify with `📌 Pinned standing instruction <n>: <normalized>` plus a note that the rule is injected into every session in all memory modes and takes effect from the next message; on failure it SHALL notify with `❌ <error>` at `warning` severity and store nothing. Before handling a command, the extension SHALL load the file if it is not already loaded.

#### Scenario: Pinned instruction echoes normalized text
- **WHEN** `/memory-pin never   run find / from root` is called
- **THEN** the stored instruction is `never run find / from root` and the notification includes `Pinned standing instruction 1: never run find / from root` and the every-session note

#### Scenario: Blocked pin warns and stores nothing
- **WHEN** the user attempts to pin text blocked by the content scanner
- **THEN** the notification has `warning` severity and begins with `❌`, matches `Blocked:`, and no instruction is stored
