## ADDED Requirements

### Requirement: Interactive fragment patch

The interactive memory_patch tool SHALL require target (memory, user, project or failure), nonblank old_text and a string new_text, which may be empty. It SHALL edit only the selected target without changing the maintenance child tool list.

#### Scenario: Project selection
- **WHEN** project and global memory both contain the requested sentence and the target is project
- **THEN** only the current project's entry changes

#### Scenario: Missing replacement
- **WHEN** new_text is omitted
- **THEN** the tool refuses without writing

### Requirement: Unique literal lookup

A patch SHALL match exactly one occurrence across decoded entries, counting overlaps and distinct scopes. Only when there is no literal match MAY it retry after stripping a recognized search-result prefix for the selected target. Failure SHALL leave disk unchanged.

#### Scenario: Literal brackets
- **WHEN** replacing "Use [build] command" with "Run tests" in "Use [build] command daily."
- **THEN** the saved text is "Run tests daily."

#### Scenario: Missing literal
- **WHEN** "Use [build] command" is sought in "Run the command daily."
- **THEN** no match is reported and the file is unchanged

#### Scenario: Pasted result
- **WHEN** the only match for "[target=user] Likes tea" is the user entry "Likes tea"
- **THEN** the patch edits that entry using the displayed body

#### Scenario: Overlap
- **WHEN** old_text is "ana" in "banana"
- **THEN** ambiguity is reported and the file is unchanged

#### Scenario: Scoped copies
- **WHEN** identical failure bodies match in two project scopes
- **THEN** neither copy is patched

### Requirement: Fragment preservation

A patch SHALL splice literal text including internal whitespace and newlines, preserve sibling facts, creation date and scope, and update the last-edit date on change. Empty new_text SHALL delete the match and collapse one doubled space at the join. The normal outer whitespace rules apply.

#### Scenario: One correction
- **WHEN** "red" becomes "blue " in "We use redcar daily. Keep this."
- **THEN** reloading yields one entry "We use blue car daily. Keep this." with original creation date and scope and today's edit date

#### Scenario: Delete one word
- **WHEN** "very" is deleted from "Run very fast."
- **THEN** the stored body is "Run fast."

### Requirement: Patch validation

The resulting body MUST pass the existing content scan and remain one nonblank entry after reload. A patch SHALL refuse standalone § lines, decoded duplicates in the same scope and enforced capacity overflow before publication. Prompt use SHALL retain existing fencing and frozen snapshot rules.

#### Scenario: Explicit separator
- **WHEN** new_text contains "one\n§\ntwo"
- **THEN** the patch fails and reloading returns the original single entry with its metadata

#### Scenario: Separator formed at a boundary
- **WHEN** "old" in "old\ntwo" becomes "one\n§"
- **THEN** the patch fails and reloading returns the original single entry

#### Scenario: Separator exposed by deletion
- **WHEN** "x" is deleted from "one\n§x\ntwo"
- **THEN** the patch fails and reloading returns the original single entry

#### Scenario: Empty body
- **WHEN** deleting the entire body
- **THEN** the tool refuses and directs the caller to memory_remove

#### Scenario: Duplicate after leading deletion
- **WHEN** deleting "Remove" from "Remove Keep this." alongside "Keep this."
- **THEN** both entries remain unchanged and a duplicate is reported

#### Scenario: Duplicate after trailing deletion
- **WHEN** deleting "Remove" from "Keep this. Remove" alongside "Keep this."
- **THEN** both entries remain unchanged and a duplicate is reported

#### Scenario: Enforced capacity
- **WHEN** the encoded patch would exceed the target limit in legacy-inject mode
- **THEN** it fails without writing

#### Scenario: Advisory capacity
- **WHEN** an otherwise valid patch exceeds the same limit in policy-only mode
- **THEN** it succeeds after verification

### Requirement: Patch retry precondition

Patch success SHALL require verified publication. On a conflict the patch SHALL retry within the existing bound only if the original decoded body and scope remain the unique match for the original fragment. Otherwise it SHALL report a conflict without replay and reconcile to disk.

#### Scenario: Unrelated concurrent change
- **WHEN** another writer edits a different entry after publication and the patch survives
- **THEN** success reflects both changes, the observer receives the verified state once and no second publish occurs

#### Scenario: Same entry edited after publication
- **WHEN** "Fridays" becomes "Fridays only" and another writer changes that body to "Fridays only at noon" before verification
- **THEN** the patch reports a conflict and leaves "Fridays only at noon" on disk without a second substitution
