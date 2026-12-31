# project-scoping Specification

## Purpose
Detects the active project from a working directory, resolves the project identity and project-scoped memory/skills directories, and keeps project memory bound to the active session's working directory as it changes.

## Requirements

### Requirement: Project detection boundaries
The extension SHALL treat the user's home directory, the filesystem root `/`, and a working directory without a usable basename as having no project, returning no project name and no memory directory. Any other directory SHALL be treated as a project.

#### Scenario: Home directory is not a project
- **WHEN** the working directory is the user's home directory
- **THEN** project detection returns no project name and no memory directory

#### Scenario: Ordinary directory is a project
- **WHEN** the working directory is `/tmp/demo-repo`
- **THEN** project detection returns the project name `demo-repo`

### Requirement: Project memory directory resolution
When a project is detected, the extension SHALL place its project memory directory at `<agentRoot>/<projectsMemoryDir>/<projectName>`, where `projectsMemoryDir` is the configured normalized directory name or `projects-memory` by default.

#### Scenario: Memory directory follows configured projects directory
- **WHEN** a project named `demo-repo` is detected with the default configuration
- **THEN** its memory directory is `<agentRoot>/projects-memory/demo-repo`

#### Scenario: Skills directory sits under the project memory directory
- **WHEN** project detection runs for `demo-repo`
- **THEN** its skills directory is `<agentRoot>/projects-memory/demo-repo/skills`

### Requirement: Non-git project identity
Outside a Git repository, the extension SHALL use the working directory's basename as the project name.

#### Scenario: Directory outside a repository
- **WHEN** the working directory is not inside any Git work tree
- **THEN** the project name is the directory's basename

### Requirement: Git repository identity
Inside a Git repository the extension SHALL use the repository root's basename as the project name for the repository root and every subdirectory within it, so all subdirectories of one checkout share one project memory store. When the resolved repository root is the home directory or the working directory itself, the working directory basename SHALL be used.

#### Scenario: Subdirectory scopes to the repository
- **WHEN** the working directory is `packages/api` inside the repository `my-project`
- **THEN** the project name is `my-project`

#### Scenario: Repository root uses its own basename
- **WHEN** the working directory is the root of repository `my-project`
- **THEN** the project name is `my-project`

### Requirement: Linked worktree identity
The extension SHALL give a linked Git worktree the same project identity and memory directory as its main checkout by resolving the shared repository root through the worktree's `.git` file pointer and its common Git directory, without spawning a `git` process. For a linked worktree of a bare repository, the project name SHALL be the bare repository directory's basename (for example `repo.git`).

#### Scenario: Linked worktree shares the main checkout identity
- **WHEN** the working directory is a linked worktree named `issue-123` of repository `my-project`
- **THEN** project detection returns `my-project` and the same memory directory as the main checkout

#### Scenario: Bare-repository worktree names the bare directory
- **WHEN** the working directory is a linked worktree of bare repository directory `repo.git`
- **THEN** the project name is `repo.git`

### Requirement: Existing cwd-basename memory bridge
The extension SHALL keep using an existing project store stored under the working directory's basename when the repository-derived name's directory does not exist but the cwd-basename directory does, so upgrading never orphans memory written under the old cwd-basename identity. Once the repository-named store exists, the repository name SHALL win.

#### Scenario: Existing legacy-named store is preserved
- **WHEN** `projects-memory/api` exists and detection runs from `my-project/packages/api`
- **THEN** the project name is `api` and the existing store is used

#### Scenario: Fresh repository adopts repository name
- **WHEN** no `projects-memory/my-project` or `projects-memory/api` directory exists and detection runs from `my-project/packages/api`
- **THEN** the project name is `my-project`

### Requirement: Repository identity caching
The extension SHALL cache the repository-root lookup outcome for each resolved working directory for the lifetime of the process. A repeated detection for the same resolved working directory SHALL reuse the cached repository root or cached absence instead of inspecting `.git` again.

#### Scenario: Cached absence ignores a repository created later
- **WHEN** detection first runs in `my-project/packages/api` while no `.git` exists there or above, and a repository is then initialized at `my-project`
- **THEN** a later detection for the same resolved `my-project/packages/api` cwd still uses the cached absence and returns `api` until the process restarts

### Requirement: Repository skills directory discovery
For a detected project, the extension SHALL resolve the repository skills directory as `<worktreeTop>/.agents/skills`, where `worktreeTop` is the nearest ancestor carrying a `.git` entry (file or directory). A linked worktree SHALL anchor on its own top folder, not the main checkout, and no repository skills directory is reported outside Git or when the top is the home directory.

#### Scenario: Repo root and subdirectory resolve the same repo skills directory
- **WHEN** detection runs in repository `my-project` or its `packages/api` subdirectory
- **THEN** the repository skills directory is `<my-project>/.agents/skills`

#### Scenario: Linked worktree anchors on itself
- **WHEN** detection runs in linked worktree `issue-123`
- **THEN** the repository skills directory is `<worktree>/.agents/skills` and not the main checkout's `.agents/skills`

#### Scenario: Bare-repo worktree anchors on the worktree
- **WHEN** detection runs in a linked worktree of a bare repository
- **THEN** the repository skills directory is `<worktree>/.agents/skills`

#### Scenario: Crafted gitdir pointer is not followed for repo skills
- **WHEN** a directory contains a `.git` file pointing at another repository's worktrees directory
- **THEN** the repository skills directory is `<that directory>/.agents/skills`

#### Scenario: Outside Git there is no repository skills directory
- **WHEN** detection runs in a directory with no `.git` ancestor, or in the home directory
- **THEN** the repository skills directory is absent

### Requirement: Project-scoped memory store limits
A project-scoped memory store SHALL use the configured `projectCharLimit` as its character limit instead of the global memory limit.

#### Scenario: Project store uses project limit
- **WHEN** a project store is created with `projectCharLimit` set to a custom value
- **THEN** that store enforces the configured project character limit

### Requirement: Project binding from session working directory
The extension SHALL bind the active project from the session working directory at session start and from the working directory supplied by tool execution, never from the extension registration process working directory. Project-scoped memory reads and writes SHALL use the currently bound project store.

#### Scenario: Session cwd wins over launch directory
- **WHEN** the extension is registered from one directory and the active session and tool calls run with a different cwd
- **THEN** project memory reads and writes target the session cwd's project directory, not the launch directory's

#### Scenario: Tool call with a new cwd rebinds the project
- **WHEN** a memory tool executes with a cwd that detects a different project memory directory
- **THEN** the extension switches to and loads the newly detected project store

### Requirement: Rebinding lifecycle and failure
When binding a project, the extension SHALL reload the project store only when the detected memory directory changes. If loading the newly bound project store fails, the extension SHALL clear the active project memory directory, store, and project name and SHALL propagate the load error to the caller. When the working directory is no longer inside a project, the extension SHALL clear the active project store and project name.

#### Scenario: Unbinding outside a project
- **WHEN** the active session's cwd is changed to the home directory
- **THEN** the active project store and project name are cleared

#### Scenario: Failed project load clears binding and rethrows
- **WHEN** the newly detected project store fails to load
- **THEN** the extension clears the bound project memory directory, store, and name
- **AND** the load error is propagated to the caller

#### Scenario: Same project does not reload store
- **WHEN** a session rebinds to a cwd that resolves to the same project memory directory
- **THEN** the existing project store is kept without reloading from disk

### Requirement: Manual project memory listing command
The `/memory-switch-project` command SHALL list every project directory under the resolved projects root that contains a `MEMORY.md` file, sorted by name and annotated with each project's entry count (entries separated by the `\n§\n` delimiter). When no project memories exist it SHALL notify that no project memories were found. The command SHALL not change the active project; the active project remains auto-detected from the current directory.

#### Scenario: Existing projects are listed with entry counts
- **WHEN** the user runs `/memory-switch-project` and project memories exist
- **THEN** the command lists each project directory containing `MEMORY.md` in sorted order with its entry count

#### Scenario: No project memories
- **WHEN** the user runs `/memory-switch-project` and the projects root has no project directories with `MEMORY.md`
- **THEN** the command notifies that no project memories were found
