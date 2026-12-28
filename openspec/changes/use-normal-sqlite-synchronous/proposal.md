## Why

Importing session history gets faster on Node, most visibly on Windows, where the median five-process import dropped from 2.9 s to 2.0 s. Saving a memory should also wait for the disk less often, but that was not measured. On Node, Pi waits for a disk flush on every SQLite commit today, although most of that data can be rebuilt from Markdown and Pi's session files.

Tier: full. Capability: `memory-store`. Not breaking.

## What Changes

- Set SQLite `synchronous = NORMAL` on the connections that Pi keeps open for `sessions.db` and for the lock databases. SQLite then flushes at checkpoints instead of at every commit.
- Set it explicitly, so Node and Bun use the same level. On macOS today, Node uses FULL and Bun already uses NORMAL for these databases.
- Apply NORMAL only when write-ahead logging (WAL) is active. A connection that cannot use WAL keeps SQLite's default level, FULL.
- State in the spec what a crash can lose and what the next startup repairs.

### What a crash can lose

| Event | Effect on SQLite |
|---|---|
| Pi crashes or is killed | No committed write is lost. Same as today. |
| Power cut or OS crash | The most recent commits may be missing. The database opens at an earlier commit and is not corrupted, provided the disk honors flushes. |

After a power cut, the next startup repairs global memories, the current project's memories, and session history whose JSONL files still exist. Three effects remain:

- Recent recall counts (`hit_count`, `last_hit_at`) are lost for good.
- `memory_search` can show a deleted memory again, or miss a new one, for a project other than the one Pi starts in. This lasts until Pi starts in that project, writes a memory to it, or the user runs `/memory-sync-markdown`.
- Session history whose JSONL file has since been deleted cannot be indexed again.

### Evidence

PR #385 (closed) ran 163 rounds on Windows CI. Each round had five processes importing 200 sessions. FULL and NORMAL alternated on the same runners.

| | FULL | NORMAL |
|---|---|---|
| Rounds | 84 | 79 |
| Median import | 2.9 s | 2.0 s |
| Slowest import | 17.9 s | 14.8 s |
| Mean commit time per import | 1.6 s | 0.5 s |
| Commits over 250 ms | 27 | 8 |
| Longest single commit | 0.66 s | 4.8 s |

On Linux the median went from 0.79 s to 0.74 s.

This change does not fix long freezes. One NORMAL commit took 4.8 s on a stalled disk, and one NORMAL round paused long enough to lose its 5-second test lease. Another process took over and finished the import. PR #383 has the earlier stall investigation, and PR #382 already reduced lease-renewal writes.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `memory-store`: adds requirements for the sync level, commit durability, and recovery after lost commits. All are ADDED. The existing requirement "SQLite schema and connection behavior" stays as it is.

## Impact

- **Code**: `src/store/db.ts`, `src/store/atomic-lock-coordinator.ts`, and one small shared helper under `src/store/sqlite/`, which `openspec/code-map.yaml` already covers.
- **Tests**: new `tests/store/db-durability.test.ts`. Existing assertions stay unchanged.
- **Docs**: "SQLite details" in `website/content/storage.mdx`, and `[Unreleased]` in `CHANGELOG.md`.
- **Dependencies, config, file format**: no change. The setting belongs to a connection and is not stored in the database file.

## Out of scope

- A config key for the sync level.
- The connections used for corruption rebuild and extension-root migration. They keep FULL.
- Flushing Markdown files to disk when Pi saves them. Pi does not do this today.
- Preventing long pauses on a stalled disk.
- Changing the checkpoint size, the lock timeouts, or which projects startup sync covers.
- The 0.14.3 release and its changelog section.
