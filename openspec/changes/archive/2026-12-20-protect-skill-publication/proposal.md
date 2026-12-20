## Why

Skill updates can silently overwrite each other when two sessions patch or update the same skill at once, failed writes leave temporary files behind, and a legacy migration that throws still reports a retryable failure as complete. Users can lose a skill change or see a skill directory that cannot be cleaned up after a partial write.

Tier: full. Capability: `skills`. Not breaking.

## What Changes

- Remove the temporary file when a skill write, migration write, or migration sentinel rename fails, leaving any existing destination unchanged.
- Serialize concurrent mutations of the same skill across sessions with the existing scoped lock, re-reading the skill inside the lock so updates are not lost, while keeping lock storage outside skill roots and repository worktrees.
- Pin project identity and roots for the duration of a locked mutation, re-check trust after lock acquisition, and refuse operations when trust is revoked or the active project changes while waiting; branch moves lock both endpoints in deterministic order.
- Refuse untrusted and hidden repository skill mutations before acquiring a lock, preserving the project trust gate and existing symlink containment checks.
- Serialize legacy skill migration across sessions, lock flat-source and destination paths before re-reading so a concurrent patch is preserved, write the sentinel atomically only after a clean run, retry failed runs without a sentinel, and skip acquiring the migration lock when no legacy work exists.
- Track contended mutation lock waits so last-session teardown closes the coordinator only after pending acquisitions settle, without reopening an evicted coordinator handle.
- Record migration timing through the existing lifecycle timing flag with a static label that carries no skill names, paths, descriptions, or bodies.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. The behavior is added as new requirements under `ADDED Requirements` in `skills`.

## Impact

- **Code**: `src/store/skill-store.ts`.
- **Tests**: a new `tests/store/skill-store-reliability.test.ts` covers write cleanup, concurrent mutations, lock placement and trust ordering, migration retries and fast path, and content-free timing. Existing cleanup helpers in skill tests adapt to the pinned lock database handle without changing assertions.
- **Storage**: existing SQLite mutation-lock database and existing lock lifecycle. No new files in managed skill roots or repository worktrees.

## Out of scope

- Changing skill file layout, frontmatter format, tool parameters, scope classification, similarity thresholds, or trust policy.
- Changing the existing lock coordinator algorithm, wait budget, stale lease window, or lifecycle timing configuration.
- New runtime dependencies or telemetry backends.
- Cross-device move copy semantics beyond temporary-file cleanup.
