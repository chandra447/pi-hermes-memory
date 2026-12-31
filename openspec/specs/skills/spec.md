# skills Specification

## Purpose
Defines procedural memory behavior: the `skill_manage` tool, global and project skill storage and trust rules, SKILL.md formatting and round-tripping, Pi discovery contributions, and the `/memory-skills` command.

## Requirements

### Requirement: Tool surface and result envelope
The extension SHALL register the LLM-callable tool named `skill_manage` with actions `create`, `view`, `patch`, `update`, `edit` (legacy alias of `update`), and `delete`, and SHALL return every result as a JSON text content block with a `details` object.

#### Scenario: Tool registration metadata
- **WHEN** the extension registers its tools with the host
- **THEN** a tool named `skill_manage` is registered with label `Skill Manager`, a non-empty description, prompt snippet, prompt guidelines, and a parameter schema exposing the action, name, skill_id, description, scope, section, content, when_to_use, procedure_steps, pitfalls, and verification_steps fields
- **AND** the parameter schema rejects unknown properties

#### Scenario: Unknown action is rejected
- **WHEN** `skill_manage` is called with an action outside the supported set (normally rejected first by the host's enum validation)
- **THEN** the result has `success: false`
- **AND** the error names the unknown action and lists `create, view, patch, update, delete` (omitting `edit`)

#### Scenario: Result envelope
- **WHEN** a `skill_manage` action reaches the skill store or hits the unknown-action fallback
- **THEN** the tool returns one text content block containing the JSON-serialized result
- **AND** the `details` field carries that same result object
- **WHEN** `view` is called without `skill_id`
- **THEN** the text block contains `{ "success": true, "skills": [...] }` while `details` contains only `{ "skills": [...] }`
- **WHEN** tool-side input validation fails or `view` cannot find the requested `skill_id`
- **THEN** the JSON error is returned in the text content block and `details` is an empty object

#### Scenario: Legacy edit alias
- **WHEN** `skill_manage` is called with action `edit` and a `skill_id`
- **THEN** it performs the same full rewrite as action `update`

### Requirement: Skill identifiers and scopes
The extension SHALL identify every skill by a stable id of the form `global:<slug>` or `project:<projectName>:<slug>`, where `<slug>` is the skill name lowercased, with runs of non-alphanumeric characters replaced by `-`, leading and trailing `-` removed, and finally truncated to at most 64 characters (truncation can leave a trailing `-`).

#### Scenario: Global and project ids
- **WHEN** a skill named `Debug TypeScript Errors` is created in scope `global`
- **THEN** its id is `global:debug-typescript-errors`
- **WHEN** the same skill is created in scope `project` for project `demo-project`
- **THEN** its id is `project:demo-project:debug-typescript-errors`

#### Scenario: Empty slug is rejected
- **WHEN** a skill name contains no alphanumeric characters
- **THEN** creation fails with an error that the name produces an empty slug

#### Scenario: Project scope requires an active project
- **WHEN** a skill creation or scope move targets `project` with no active project detected
- **THEN** the operation fails with an error that project skills require an active project
- **AND** no file is written

#### Scenario: Omitted scope classification outside the tool
- **WHEN** a skill is created without an explicit scope by a caller other than the `skill_manage` tool (which always requires `scope`) while a project is active
- **THEN** the skill is classified as `project` when its text contains at least two strong project signals (project name, "this repo"/"this repository"/"this project"/"our codebase"/"our app", config-file names such as `package.json` or `tsconfig.json`, repo-relative paths under `src/`, `apps/`, `scripts/`, `tests/`, etc., or package-manager run/test/build/deploy commands) or one strong signal plus one weaker signal (deploy, release, migrate, monorepo, workspace, staging, production, team/codebase/repo convention)
- **AND** otherwise it is classified as `global`
- **AND** without an active project an omitted scope defaults to `global`

### Requirement: Create validation and structured body
The extension SHALL require `name`, `description`, a body (`content` or structured fields), and `scope` for `skill_manage` action `create`, and SHALL render structured fields into a fixed four-section Markdown body.

#### Scenario: Required create fields
- **WHEN** `create` is called without `name`, `description`, `scope`, or any body input
- **THEN** the action returns `success: false` with an error naming the missing requirement
- **AND** nothing is written to disk

#### Scenario: Raw content takes precedence
- **WHEN** `create` is called with non-blank `content` plus structured fields
- **THEN** the trimmed `content` is used as the skill body and the structured fields are ignored

#### Scenario: Structured body rendering
- **WHEN** `create` is called without `content` but with `when_to_use`, `procedure_steps`, and `verification_steps`
- **THEN** the body contains `## When to Use`, `## Procedure`, `## Pitfalls`, and `## Verification` sections in that order
- **AND** procedure and verification steps are rendered as `1. ...`, `2. ...` ordered lists and pitfalls as `- ...` bullets
- **AND** an omitted empty pitfalls list renders `- No notable pitfalls recorded yet.`

#### Scenario: Structured body prerequisites
- **WHEN** `create` omits `content` and is missing `when_to_use`, `procedure_steps`, or `verification_steps`
- **THEN** the action fails with an error naming the first missing structured field

### Requirement: Skill file layout and SKILL.md format
The extension SHALL store each skill as `<root>/<slug>/SKILL.md`, writing YAML frontmatter with `name`, double-quoted `description`, `version`, `created`, `updated`, and an optional `display_name`, followed by the Markdown body.

#### Scenario: Global skill file
- **WHEN** a global skill named `Debug TypeScript Errors` is created
- **THEN** the file is written to `<memoryDir>/skills/debug-typescript-errors/SKILL.md`, defaulting to `~/.pi/agent/pi-hermes-memory/skills/debug-typescript-errors/SKILL.md`
- **AND** frontmatter contains `name: "debug-typescript-errors"`, `display_name: "Debug TypeScript Errors"`, the double-quoted description, `version: 1`, and today's ISO date as both `created` and `updated`

#### Scenario: Project skill file locations
- **WHEN** a project skill is created under the default `projectSkillsLocation` of `home`
- **THEN** it is written to `~/.pi/agent/projects-memory/<project>/skills/<slug>/SKILL.md`
- **WHEN** `projectSkillsLocation` is `repo` inside a Git worktree and the project is trusted
- **THEN** it is written to `<worktreeTop>/.agents/skills/<slug>/SKILL.md`

#### Scenario: Display name only when distinct
- **WHEN** the stored name equals the trimmed display name, or the display name is empty
- **THEN** the generated frontmatter omits `display_name`
- **AND** strings in frontmatter are double-quoted using JSON-compatible escaping

#### Scenario: Lazy repo write root creation
- **WHEN** repo mode is active for a project
- **THEN** session startup creates the global skills directory but does not create the repository `.agents/skills` directory
- **AND** the repository skills directory is created on the first project skill write

#### Scenario: Session startup roots in home mode
- **WHEN** session startup runs in home mode
- **THEN** both the global skills directory and the project home skills directory are created

### Requirement: Create conflict detection
The extension SHALL refuse creating a skill when the same scope already contains that slug, when a global candidate is too similar to an existing global skill, when a global name collides with an existing Pi global skill, or when the destination path is already occupied.

#### Scenario: Exact duplicate in same scope
- **WHEN** creating a skill whose slug already exists in the same scope
- **THEN** the result has `success: false`, `conflictType: "duplicate"`, `suggestedAction: "patch"`, and `similarSkillIds` containing the existing id

#### Scenario: Similar global skill
- **WHEN** creating a global skill whose name similarity exceeds 0.7 and description similarity exceeds 0.75 against an existing global skill
- **THEN** the result has `success: false`, `conflictType: "similar"`, and `suggestedAction: "patch"`

#### Scenario: Near-name global collision with different intent
- **WHEN** creating a global skill whose name similarity exceeds 0.7 but description similarity is at most 0.75 against an existing global skill
- **THEN** the result has `success: false`, `conflictType: "name-collision"`, and `suggestedAction: "rename"`

#### Scenario: Shadowing Pi's own global root
- **WHEN** creating a global skill with a slug that already exists at `~/.pi/agent/skills/<slug>/SKILL.md` and that directory is separate from the extension's global skills directory
- **THEN** creation is refused with `conflictType: "name-collision"` and `suggestedAction: "rename"`
- **AND** the error names Pi's existing SKILL.md path
- **AND** no file is written under the extension's global skills directory

#### Scenario: Project scope reuses a Pi global name
- **WHEN** a project skill is created with a slug that exists in Pi's global skills root
- **THEN** creation succeeds in the project scope

#### Scenario: Project scope skips global similarity checks
- **WHEN** a project skill is created with a name or description similar to a global skill
- **THEN** creation is not blocked by global similarity or shadowing checks

### Requirement: Write containment and atomic writes
The extension SHALL prevent skill writes from escaping the intended skills root and SHALL write skill files atomically.

#### Scenario: Occupied destination path blocks writes
- **WHEN** `<root>/<slug>` already exists as a directory, file, or symbolic link
- **THEN** `create` fails with `conflictType: "duplicate"` and an error describing whether the entry is a symbolic link, directory, or file
- **AND** a scope move fails with `conflictType: "scope-conflict"` describing the same
- **AND** nothing is written through the existing entry

#### Scenario: Repo-mode containment boundary
- **WHEN** repo mode writes into `<worktreeTop>/.agents/skills` and the root or any ancestor resolves through a symbolic link outside `<worktreeTop>`
- **THEN** the write is refused with an error naming the resolved path outside the boundary
- **AND** no directory or file is created at the link target, including an empty `<root>` directory

#### Scenario: Destination directory cleanup on failure
- **WHEN** a move fails during the same-filesystem rename
- **THEN** the destination slug directory prepared for the move is removed so a retry does not fail with an already-exists error

#### Scenario: Cross-device move fallback and rollback
- **WHEN** moving a skill across filesystems
- **THEN** the source bytes are copied unchanged to the destination and the source is removed
- **WHEN** removing the source then fails
- **THEN** the destination copy is removed on a best-effort rollback and the operation reports failure

### Requirement: View and index listing
The extension SHALL let `skill_manage` action `view` list indexed skills or return one full skill document.

#### Scenario: View all skills
- **WHEN** `view` is called without `skill_id`
- **THEN** the result has `success: true` and a `skills` array containing all indexed global and project skills
- **AND** the index is sorted by `updated` descending, then `created` descending, then scope, then display name or name

#### Scenario: View one skill
- **WHEN** `view` is called with an existing `skill_id`
- **THEN** the result has `success: true` and includes the skill's `skillId`, `scope`, `fileName`, `path`, `name`, optional `displayName`, `description`, `version`, `created`, `updated`, and `body`

#### Scenario: View missing skill
- **WHEN** `view` is called with a `skill_id` that does not resolve to a readable skill
- **THEN** the result has `success: false` and an error containing `not found`

#### Scenario: Directory scanning and flat files
- **WHEN** a skills root is indexed
- **THEN** every non-hidden directory containing a `SKILL.md` at any nesting depth is listed as a skill named after that directory, while directories whose names start with `.` are skipped
- **AND** flat `.md` files other than `SKILL.md` directly under the global skills root are listed with slugs derived from their filenames, while project roots ignore flat files

### Requirement: Patch behavior and content normalization
The extension SHALL patch exactly one named Markdown section of a skill by `skill_id`, rejecting malformed payloads and preserving all other sections.

#### Scenario: Patch requirements
- **WHEN** `patch` is called without `skill_id`, without `section`, or without usable content
- **THEN** the action returns `success: false` with an error naming the missing requirement

#### Scenario: Section matching and replacement
- **WHEN** `patch` targets a section whose `## <name>` heading matches case-insensitively, ignoring leading `#` characters in the section argument
- **THEN** the content between that heading and the next `## ` heading is replaced with the normalized content
- **AND** all other sections remain unchanged
- **AND** the skill's `version` increments by one and `updated` becomes today's ISO date

#### Scenario: Appending a missing section
- **WHEN** `patch` targets a section not present in the body
- **THEN** a new `## <name>` section is appended with the normalized content

#### Scenario: JSON array coercion
- **WHEN** patch content is a JSON string array
- **THEN** entries for `Procedure` and `Verification` become numbered ordered-list lines, `Pitfalls` entries become `- ` bullet lines, `When to Use` entries are joined with blank lines, and entries for other sections become bullet lines
- **AND** leading list markers on items are stripped before list formatting
- **AND** non-string items and blank items are ignored

#### Scenario: Rejected patch payloads
- **WHEN** patch content is empty, a JSON object, an unparseable or empty JSON array, or contains any Markdown heading line (`#` through `######` followed by text)
- **THEN** the patch fails with a descriptive error
- **AND** the skill file and its version remain unchanged

#### Scenario: Patch a missing skill
- **WHEN** `patch` targets an unknown `skill_id`
- **THEN** it returns `success: false` with a not-found error, or the project-trust error when the skill is hidden by the trust gate

### Requirement: Update and edit behavior
The extension SHALL support full description and body rewrites through `update` and its `edit` alias by `skill_id`.

#### Scenario: Update validation
- **WHEN** `update` is called without `skill_id`, or with none of `description`, `content`, or structured body fields
- **THEN** the action returns `success: false` with an error naming the missing requirement

#### Scenario: Update replaces fields
- **WHEN** `update` supplies a new `description` and `content`
- **THEN** the stored description and body are replaced, `version` increments, and `updated` becomes today's ISO date

#### Scenario: Description-only and body-only updates
- **WHEN** `update` supplies only a description
- **THEN** the existing body is preserved
- **WHEN** `update` supplies only a body
- **THEN** the existing description is preserved

#### Scenario: Structured update body
- **WHEN** `update` omits `content` and supplies structured fields
- **THEN** the body is rendered from `when_to_use`, `procedure_steps`, `pitfalls`, and `verification_steps` in the same four-section format as create
- **AND** an omitted pitfalls list still renders the default pitfalls bullet

### Requirement: SKILL.md frontmatter parsing and preservation
The extension SHALL parse YAML frontmatter, including folded and literal block scalars and plain scalar continuation lines, and SHALL rewrite only the frontmatter keys it changes when patching or updating a skill.

#### Scenario: Parsing scalar styles
- **WHEN** a skill's frontmatter uses `description: >-` folded block scalar
- **THEN** the description is read as the folded text without the `>-` marker
- **WHEN** it uses a `|` literal block scalar
- **THEN** line breaks are preserved
- **WHEN** a plain scalar continues on indented lines
- **THEN** the continuation lines are folded into the value
- **WHEN** a string value is double-quoted
- **THEN** it is decoded as a JSON string

#### Scenario: Missing or unquoted metadata defaults
- **WHEN** a skill file omits `name`, `version`, `created`, or `updated`
- **THEN** the name defaults to the folder slug, version defaults to 1, and missing dates default to today's date

#### Scenario: Preserving unmodeled frontmatter
- **WHEN** patching or updating a hand-written skill whose frontmatter includes keys such as `license`, `allowed-tools`, nested `metadata`, `disable-model-invocation`, or `custom`
- **THEN** those keys and their formatting remain byte-identical in the rewritten file
- **AND** key order, folded or multiline descriptions, file line-ending style (LF or CRLF), and keys whose values already match the requested value are preserved
- **AND** a changed string value is emitted as a double-quoted one-line value without leaving dangling continuation lines

#### Scenario: Unrewritable frontmatter is refused
- **WHEN** a skill file starts with `---` but has no closing frontmatter delimiter
- **THEN** patch and update fail with a frontmatter error and leave the file bytes unchanged
- **WHEN** a skill file has no frontmatter block at all
- **THEN** patch and update add a generated frontmatter block while keeping the skill content

### Requirement: Content safety scanning
The extension SHALL scan skill text for injection, exfiltration, invisible Unicode, and secret patterns before writing.

#### Scenario: Blocked create content
- **WHEN** `create` receives a name, description, or body containing prompt-injection or exfiltration patterns, invisible Unicode characters, or recognized secret patterns
- **THEN** creation fails with `success: false` and an error beginning with `Blocked:`

#### Scenario: Blocked patch or update content
- **WHEN** `patch` or `update` receives content matching a blocked pattern
- **THEN** the operation fails with `success: false` and a `Blocked:` error
- **AND** the existing skill file and version remain unchanged

### Requirement: Delete and directory cleanup
The extension SHALL delete a skill by `skill_id` and remove empty directories left behind inside the owning skills root without deleting the skills root itself.

#### Scenario: Delete removes file and prunes parents
- **WHEN** `delete` is called for an existing skill
- **THEN** its SKILL.md file is removed
- **AND** empty slug and intermediate directories inside the owning skills root are removed while the skills root itself remains

#### Scenario: Delete a missing skill
- **WHEN** `delete` targets an unknown `skill_id`
- **THEN** it returns `success: false` with a not-found error, or the project-trust error when the skill is hidden by the trust gate

#### Scenario: Same slug across scopes
- **WHEN** global and project skills share a slug
- **THEN** both coexist with distinct ids and deleting one does not remove the other

### Requirement: Move between scopes
The extension SHALL move a skill between `global` and `project` scopes when the user requests a move from the `/memory-skills` manager (`g` for global, `p` for project), enforcing conflict, project, and trust rules. Scope moves are not exposed as a `skill_manage` action.

#### Scenario: Successful move
- **WHEN** a move of a global skill to `project` is requested from the skills manager
- **THEN** the skill file is relocated to the project write root, the global copy is removed, and the result reports the new `project:<project>:<slug>` id and path
- **AND** an empty source slug directory is pruned

#### Scenario: Move to same scope
- **WHEN** a move targets the skill's current scope
- **THEN** it returns `success: true` with a message that the skill is already in that scope and changes nothing

#### Scenario: Destination slug already exists
- **WHEN** the destination scope already contains the slug in any of its roots
- **THEN** the move fails with `conflictType: "scope-conflict"`, `suggestedAction: "update"`, and an error naming the existing path and its configured root label or a fallback root description
- **AND** the source skill stays in place

#### Scenario: Destination global conflicts
- **WHEN** moving to `global` and a similar global skill exists
- **THEN** the move fails with `conflictType: "similar"` and `suggestedAction: "patch"`
- **WHEN** moving to `global` and a near-name global skill with different intent exists
- **THEN** the move fails with `conflictType: "name-collision"` and `suggestedAction: "rename"`

#### Scenario: Move to project without active project
- **WHEN** moving a skill to `project` with no active project
- **THEN** the move fails with an error that project skills require an active project

### Requirement: Project skill roots and precedence
The extension SHALL resolve an ordered list of project skill roots where the write root is scanned first and additional read-only roots remain visible for reading, patching, and deleting.

#### Scenario: Write root wins same-slug conflicts
- **WHEN** the write root and a fallback read root both contain a skill with the same slug
- **THEN** listing and loading return only the write-root copy

#### Scenario: Read fallback remains manageable
- **WHEN** repo mode is active and a project skill still exists in the home store
- **THEN** it is included in project listings and can be patched or deleted in place without moving it to the repo root

#### Scenario: Duplicate creation across roots
- **WHEN** creating a project skill whose slug exists in any project root
- **THEN** creation fails as a duplicate

#### Scenario: Repo mode keeps home store readable
- **WHEN** `projectSkillsLocation` is `repo`
- **THEN** the home project skills directory remains readable as a fallback while new project skills are written to the repo write root
- **AND** switching back to `home` makes repo-stored skills invisible to this extension's managed skill listings and lookups

### Requirement: Project trust gate in repo mode
The extension SHALL gate reads and writes of the repository `.agents/skills` root on Pi reporting the active project as trusted, and SHALL treat a missing trust probe as untrusted.

#### Scenario: Missing trust probe is untrusted
- **WHEN** the host context does not provide a project-trust probe
- **THEN** the project is treated as untrusted and repo-root operations are refused

#### Scenario: Untrusted repo writes refused
- **WHEN** the project is untrusted and a skill creation or scope move targets the repo write root
- **THEN** the operation fails with `success: false` and an error stating Pi has not trusted this project
- **AND** the error mentions trusting the project or setting `projectSkillsLocation` to `home`
- **AND** nothing is written to the repo root and nothing silently falls back to the home store

#### Scenario: Untrusted repo reads hidden
- **WHEN** the project is untrusted
- **THEN** skills in the repo write root are excluded from skill listings and `view` returns not found
- **AND** `patch`, `update`, or `delete` of such a repo skill returns the actionable trust error and leaves the file unchanged
- **AND** global skills and home-store project skills remain listed, readable, and editable

#### Scenario: Trusted repo access
- **WHEN** Pi reports the project as trusted
- **THEN** repo-root skills are listed and readable, and creating or moving a skill into the repo write root succeeds

#### Scenario: Trust never changes discovery contributions
- **WHEN** Pi requests skill paths for a repo-mode project
- **THEN** the returned paths are identical whether the project is trusted or untrusted

### Requirement: Pi discovery contract and resources_discover
The extension SHALL contribute its global skills directory and, when inside a project, the home project skills directory to Pi through the `resources_discover` event, and SHALL never contribute `<worktreeTop>/.agents/skills`.

#### Scenario: Contributed skill paths in a project
- **WHEN** discovery runs for a directory inside a project
- **THEN** the handler returns `skillPaths` containing the extension's global skills directory followed by `~/.pi/agent/<projectsMemoryDir>/<project>/skills`
- **AND** it binds the active project name, project write root, and fallback project read roots for subsequent skill operations

#### Scenario: Outside a project or at home
- **WHEN** discovery runs with the home directory or a directory without a project identity
- **THEN** only the extension's global skills directory is contributed
- **AND** project name and project skills directory are cleared

#### Scenario: Repo mode contributes nothing repo-local
- **WHEN** `projectSkillsLocation` is `repo` and discovery runs for a Git worktree
- **THEN** the returned paths still contain only the global skills directory and the home project skills directory
- **AND** `<worktreeTop>/.agents/skills` is never included regardless of trust

#### Scenario: Subfolder anchors on worktree top
- **WHEN** discovery runs from a subfolder inside a Git worktree in repo mode
- **THEN** the write root is anchored at the worktree's top `.agents/skills` directory, not the subfolder and not the shared main checkout root
- **AND** the home project skills path uses the repository-derived project name

#### Scenario: Repo mode outside Git falls back to home
- **WHEN** `projectSkillsLocation` is `repo` but the directory is not inside a Git worktree
- **THEN** project skills are written to the home project skills directory
- **AND** that path is contributed to Pi

#### Scenario: Skill index is driven by description only
- **WHEN** Pi loads skills from the contributed directory and formats its skill index
- **THEN** trigger text in frontmatter `description` is discoverable in the index while trigger text present only in the Markdown body is absent from the index

#### Scenario: Description parameter guidance
- **WHEN** the `skill_manage` parameter schema is inspected
- **THEN** the `description` field is documented as the discovery-only summary that Pi indexes alone, callers are told to include user-typed trigger signals, and the schema text states a 1024-character maximum
- **AND** the `when_to_use` field is documented as rendering into the skill body only and not participating in Pi's skill index

### Requirement: Skills configuration switches
The extension SHALL read `skillsEnabled` and `projectSkillsLocation` from the extension config, defaulting to `skillsEnabled: true` and `projectSkillsLocation: "home"`.

#### Scenario: Only canonical values are accepted
- **WHEN** the config file sets `projectSkillsLocation` to `home` or `repo`
- **THEN** that value is used
- **WHEN** it sets any other value
- **THEN** the default `home` is used

#### Scenario: skillsEnabled boolean
- **WHEN** the config file sets `skillsEnabled` to `false`
- **THEN** the extension omits the `skill_manage` tool, the `resources_discover` skill-path contribution, legacy skill migration, and skill root creation while still registering the `/memory-skills` command
- **WHEN** `skillsEnabled` is not the boolean `false`
- **THEN** skills remain enabled

### Requirement: Skills manager command
The extension SHALL register the `/memory-skills` command, which opens an interactive skills manager when UI is available and otherwise emits a formatted read-only skill list.

#### Scenario: Command registration and ignored arguments
- **WHEN** the extension registers its commands
- **THEN** a command named `memory-skills` is registered with a description mentioning global, active-project, and loaded external skills
- **AND** the command accepts and ignores any arguments

#### Scenario: Read-only list fallback
- **WHEN** `/memory-skills` runs without a UI or without a custom-UI capability
- **THEN** it sends an info notification containing `Procedural Skills`, a legend for `[G]` global, `[P]` project, and `[E]` external (read-only), and one section per non-empty category with each skill's name, display path, description, and id
- **WHEN** no skills exist
- **THEN** the list says no skills were found and directs the user to the `skill_manage` tool

#### Scenario: Custom UI failure falls back
- **WHEN** opening or running the custom interactive UI throws
- **THEN** the command notifies a warning that the interactive skills manager is unavailable and showing a read-only list fallback
- **AND** it then notifies the refreshed read-only skill list at info severity

#### Scenario: Loaded external skills collection
- **WHEN** the command builds the row list
- **THEN** it collects host commands whose `source` is `skill` and whose `sourceInfo.path` is a non-blank string, stripping a leading `skill:` from the command name
- **AND** it ignores malformed entries, missing names, missing paths, and non-skill sources
- **AND** external rows are marked read-only and use a stable `external:<safe-name>:<hash>` id
- **AND** external entries whose resolved path duplicates a managed skill path are omitted, and duplicate external paths keep only the first entry

### Requirement: Skills manager interaction and batch actions
The extension SHALL support selection, filtering, sorting, moving, and deleting in the interactive skills manager with safe confirmation and partial-failure reporting.

#### Scenario: List sorting and categories
- **WHEN** the manager renders skills
- **THEN** rows are categorized `G` for global, `P` for project, and `E` for external
- **AND** the default sort mode is `updated`, cycling with `s` through `updated`, `created`, and `name`
- **AND** updated/created sorts order by recency descending with category and name tie-breakers, and name sort orders by display name then category order `G`, `P`, `E`

#### Scenario: Search and category filters
- **WHEN** the user types a search query via `/`, `tab`, or a printable key from list focus
- **THEN** rows are fuzzy-filtered against display name, name, description, path, and display path
- **WHEN** the filter panel (`f`) is opened and toggled with space and applied with Enter
- **THEN** each category filter controls whether `G`, `P`, or `E` rows are shown
- **AND** applying filters with all three categories disabled restores all categories and reports that the default filters were restored
- **AND** cancelling with Escape discards pending filter changes

#### Scenario: Keymap
- **WHEN** the manager receives input in list focus
- **THEN** `space` toggles the current row selection, `a` selects all filtered rows, `n` clears all selections, `g` moves selected mutable rows to global, `p` moves selected mutable rows to project, `d` opens delete confirmation, `s` cycles sort, `f` opens filters, `tab` or `/` focuses search, arrow/page/home/end keys move the cursor, and Escape closes the overlay

#### Scenario: Delete confirmation
- **WHEN** `d` is pressed with a selection
- **THEN** the modal asks to press `y` to confirm or `n` to cancel
- **WHEN** `n` or Escape is pressed
- **THEN** deletion is cancelled, the selection is retained, and the summary says `Delete cancelled.`
- **WHEN** `y` is pressed
- **THEN** deletion runs with the selected mutable skill ids

#### Scenario: External rows are read-only
- **WHEN** only external rows are selected for move or delete
- **THEN** no move or delete action is invoked and the summary reports the blocked external read-only skill(s)
- **WHEN** mutable and external rows are selected together
- **THEN** only mutable ids are passed to the move or delete action and the blocked external rows are retained in the selection with a read-only summary appended

#### Scenario: Batch move summaries and partial failures
- **WHEN** moving one or more skills
- **THEN** duplicates in the id list are collapsed, successful moves are counted in a `Moved N skill(s) to <scope>.` summary, unchanged same-scope skills are reported as already matching the target scope, blocked or thrown failures retain their ids in the selection, and the first blocked id (or first success) becomes the focus
- **WHEN** no skills are provided
- **THEN** the summary says `Select one or more skills first.`
- **WHEN** moving to project with no active project
- **THEN** the summary says `Move to project is unavailable: no active project detected.` and the ids stay selected

#### Scenario: Batch delete summaries and partial failures
- **WHEN** deleting selected skills
- **THEN** successful deletes are counted in a `Deleted N skill(s).` summary, blocked or thrown failures retain their ids, and up to four blocked items are listed with the remainder summarized
- **WHEN** the user cancels the delete confirmation
- **THEN** the selected ids remain retained and the summary says `Delete cancelled.`

#### Scenario: Closed modal stops updates
- **WHEN** the modal is closed while an asynchronous move or delete is still running
- **THEN** no further rendering or close callbacks occur when that action resolves

### Requirement: Legacy skill migration
The extension SHALL migrate legacy Markdown skill files into the SKILL.md folder layout under the global skills directory without overwriting existing skills.

#### Scenario: Migrating legacy directory files
- **WHEN** migration runs and legacy skills exist as `~/.pi/agent/memory/skills/*.md`
- **THEN** each is rewritten to `<globalSkillsDir>/<slug>/SKILL.md` using its frontmatter name or filename as the slug, its display name, description or a `Migrated legacy skill: <slug>` default, version defaulting to 1, dates defaulting to today, and body defaulting to `# <slug>`
- **WHEN** the destination slug already exists
- **THEN** the existing skill is kept and the legacy file is skipped

#### Scenario: Flat Markdown normalization in the global root
- **WHEN** flat `.md` files other than `SKILL.md` exist directly under the global skills directory
- **THEN** each is normalized into `<slug>/SKILL.md` and the flat file is removed
- **AND** this normalization runs even when the migration sentinel already exists

#### Scenario: Migration sentinel and retry
- **WHEN** migration completes without warnings
- **THEN** a sentinel file is written so subsequent runs skip legacy migration
- **WHEN** any warning occurs during migration
- **THEN** the sentinel is not written so a later run retries

### Requirement: Skill write temporary-file cleanup
The extension SHALL write each skill file, migration sentinel, and scope-move copy through a temporary file in the destination directory and SHALL remove that temporary file if the write or final rename fails, leaving any existing destination content unchanged.

#### Scenario: Failed skill write leaves no temporary file
- **WHEN** a skill write fails after creating its temporary file, such as when the destination cannot be replaced
- **THEN** the temporary file is removed and the previous destination content remains unchanged

### Requirement: Serialized skill mutations
The extension SHALL serialize concurrent mutations of the same skill across sessions so that completed changes are not silently lost, concurrent deletes remove the skill once, and concurrent creates of the same slug yield one skill and one duplicate conflict. A mutation unable to acquire the lock within the wait budget SHALL fail with a retryable error and leave the skill unchanged.

#### Scenario: Concurrent section patches are all kept
- **WHEN** multiple patches to different sections of the same skill run concurrently
- **THEN** every section is present afterwards and the version increments once per patch

#### Scenario: Concurrent description and body updates are both kept
- **WHEN** a description-only update and a body-only update to the same skill run concurrently
- **THEN** the final skill has both the new description and the new body

#### Scenario: Concurrent deletes remove the skill once
- **WHEN** two deletes of the same skill run concurrently
- **THEN** one reports success, the other reports not found, and the skill file and empty slug directory are gone

#### Scenario: Concurrent creates produce one skill
- **WHEN** two creates for the same slug run concurrently
- **THEN** one reports success, the other reports a duplicate conflict, and one complete skill file exists

### Requirement: Skill mutation lock scope and storage
The extension SHALL acquire skill mutation locks only after project trust and skill visibility checks allow the operation, SHALL keep lock database files outside managed skill roots and outside a repository even when a custom memory directory points into it, and SHALL release each lock when its mutation succeeds or fails.

#### Scenario: Repository skill mutations leave no lock files in the worktree
- **WHEN** a trusted repository skill is created and patched
- **THEN** no lock database or lock directory is created under the repository worktree or its skills root

#### Scenario: Untrusted repository mutations refuse before locking
- **WHEN** a repository skill is hidden by the project trust gate and a patch, update, delete, or move is requested
- **THEN** the trust refusal is returned, no lock is acquired, and no lock file is created in the worktree

#### Scenario: Custom memory directory keeps lock files outside the repository
- **WHEN** the configured global memory directory and project skills write root both lie inside a repository and skills are created, patched, and moved there
- **THEN** the operations succeed and no lock database or lock directory is created anywhere in the repository

### Requirement: Trust recheck after lock acquisition
The extension SHALL re-check project trust after acquiring a mutation lock and before reading or writing a project skill, and SHALL refuse with the trust error when trust was revoked while the operation waited.

#### Scenario: Revoked trust during create wait refuses the create
- **WHEN** a project skill create waits for its lock and the project becomes untrusted before the lock is acquired
- **THEN** the create fails with the project trust error and no project skill directory is written

#### Scenario: Revoked trust during existing-skill writes refuses the write
- **WHEN** a patch, update, delete, or move of a project skill waits for its lock and the project becomes untrusted before the lock is acquired
- **THEN** each operation fails with the project trust error and the skill file remains unchanged

### Requirement: Move locks both endpoints
The extension SHALL lock both the canonical source and destination skill paths for a scope move, pin the active project identity and destination root for the operation, acquire each unique lock once in deterministic order, and re-check destination conflicts after acquiring them. A context switch or failed lock acquisition SHALL release locks already held and leave source and destination unchanged.

#### Scenario: Concurrent move and create have one winner
- **WHEN** a global skill is moved to the active project while a project skill with the same slug is created concurrently
- **THEN** exactly one succeeds, the other reports a conflict, and the remaining skill files match the winner with no overwritten destination

#### Scenario: Opposite moves do not deadlock
- **WHEN** global and project skills share a slug and are moved to each other's scopes concurrently
- **THEN** both finish without waiting for the lock timeout, both report a scope conflict, and both skill files remain unchanged

#### Scenario: Failed destination lock releases the source lock
- **WHEN** acquiring the destination lock fails during a move after the first lock was acquired
- **THEN** the move reports failure, source and destination remain unchanged, and a retry succeeds without waiting on a leaked lock

#### Scenario: Project switch during move wait refuses the move
- **WHEN** a move waits for its locks and the active project changes from one project root to another before the lock is acquired
- **THEN** the move reports that the active project changed and no skill file is written to either project root

### Requirement: Flat migration source and destination locking
The extension SHALL acquire locks for both a flat Markdown skill source and its destination skill path before re-reading the source, and SHALL write the destination from that locked re-read so a concurrent patch is preserved.

#### Scenario: Concurrent patch during flat migration is preserved
- **WHEN** a flat Markdown skill is patched while its migration waits for the destination lock
- **THEN** migration rereads the updated source under the source and destination locks, writes the patched content to the destination, and removes the flat source

### Requirement: Serialized legacy skill migration
The extension SHALL serialize legacy skill migration across sessions so each legacy file is migrated at most once per destination, SHALL normalize flat Markdown files before consulting the sentinel, and SHALL write the sentinel only after the legacy phase finishes without new warnings or thrown failures.

#### Scenario: Concurrent migration runs migrate once
- **WHEN** two sessions run legacy skill migration at the same time against the same legacy file
- **THEN** the legacy skill is migrated once in total, both runs report no warnings, and the sentinel exists

#### Scenario: Thrown migration failure retries without a sentinel
- **WHEN** a migration run throws before scanning legacy files, such as when the legacy skills path is not a directory
- **THEN** the run returns a warning, writes no sentinel, and a later run with readable legacy files migrates them and writes the sentinel

#### Scenario: Retry skips already migrated legacy files
- **WHEN** a legacy file was migrated during a run that produced a warning and migration runs again
- **THEN** the existing migrated file is unchanged, the run reports it as skipped, and no duplicate skill is created

#### Scenario: Flat migration warnings do not suppress the sentinel
- **WHEN** flat Markdown normalization records a warning while the legacy directory migrates cleanly
- **THEN** the legacy skill is migrated, the sentinel is written, and a later run still retries the flat normalization

### Requirement: Migration fast path avoids lock overhead
The extension SHALL skip acquiring the migration lock when the sentinel exists and no flat Markdown files remain, and SHALL write the sentinel without acquiring a lock when no legacy source exists.

#### Scenario: Steady state skips the migration lock
- **WHEN** the sentinel exists and no flat Markdown files remain under the global skills root
- **THEN** migration returns no work and acquires no lock

#### Scenario: Empty install records the sentinel without a lock
- **WHEN** the sentinel is missing and neither flat Markdown files nor the legacy skills directory exist
- **THEN** migration writes the sentinel atomically and acquires no lock

### Requirement: Skill lifecycle timing contains no content
When lifecycle timing is enabled, the extension SHALL emit a skill migration timing line containing only a static label and duration, and never skill names, paths, descriptions, or bodies.

#### Scenario: Migration timing omits skill content
- **WHEN** lifecycle timing is enabled and legacy skills migrate
- **THEN** one timing line names the skill migration label and duration and contains no legacy skill name, description, or body text

### Requirement: Contended acquisition across session teardown
The extension SHALL track a contended mutation lock acquisition in its shared coordinator until the acquisition settles, so last-session teardown cannot evict the coordinator and a retry cannot reopen a leaked idle handle; once the acquisition or operation settles, teardown SHALL close the coordinator.

#### Scenario: Last-session teardown during a contended mutation closes the coordinator
- **WHEN** the last session closes while a mutation waits on a held skill mutation lock and the holder then releases it
- **THEN** the waiting mutation completes, and the coordinator closes its cached handle without reopening a leaked coordinator

### Requirement: Skills manager keyboard and input handling
The `/memory-skills` manager SHALL accept legacy and Kitty CSI-u key encodings for every key it handles, call host render requests and terminal size queries only when available, and edit search text by grapheme cluster so cursor movement and deletion never split Unicode characters.

#### Scenario: Kitty CSI-u keys drive the manager
- **WHEN** the manager receives Kitty CSI-u encodings for space, g, slash, Enter, or Escape
- **THEN** they perform the same selection, move, search, filter apply, and close actions as their legacy key equivalents

#### Scenario: Search backspace keeps Unicode text well-formed
- **WHEN** the search field contains `a😀` and backspace is pressed
- **THEN** the emoji is removed as one grapheme, the value is `a`, and the rendered output has no unpaired surrogate

#### Scenario: Host UI capabilities are optional
- **WHEN** the host UI object provides only a terminal size or omits render requests
- **THEN** the manager renders and handles input without throwing and uses the available size when present
