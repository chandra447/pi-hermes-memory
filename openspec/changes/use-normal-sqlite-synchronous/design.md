## Context

See `proposal.md` for motivation and evidence.

`configureConnection()` in `src/store/db.ts` configures `sessions.db`. `open()` in `src/store/atomic-lock-coordinator.ts` configures every lock database: `.pi-hermes-locks.sqlite` files next to the memory directories, and `.consolidation-locks/locks.sqlite`. Both turn on WAL and neither sets `synchronous`.

The default depends on the SQLite build. Measured on macOS:

| Connection | Node 24.22 (SQLite 3.54.1) | Bun 1.3.14 (SQLite 3.51.0) |
|---|---|---|
| WAL database | FULL (2) | NORMAL (1) |
| Rollback journal (`journal_mode = DELETE`) | FULL (2) | FULL (2) |

Bun on Linux and Windows was not measured. A second connection to a WAL file starts at its own default, so the level must be set on every open.

## Goals / Non-Goals

**Goals:** no flush per commit on the two long-lived connection types, the same level on both runtimes, and no new corruption risk.

**Non-Goals:** durability of the last commits across a power cut, durability of Markdown files, and shorter pauses on a stalled disk.

## Decisions

### Use NORMAL only when WAL is active

SQLite documents that WAL with NORMAL stays consistent after a power cut but can roll back recent commits ([pragma](https://www.sqlite.org/pragma.html#pragma_synchronous), [WAL](https://www.sqlite.org/wal.html)). It flushes the log before a checkpoint, the database after a completed checkpoint, and the log header when it reuses the log.

With a rollback journal, SQLite documents a small corruption risk under NORMAL. `PRAGMA journal_mode = WAL` does not throw when the storage lacks shared memory. It returns the old mode. (Two processes that create the same database at once can still get `SQLITE_BUSY`, which the lock coordinator already retries.) So both callers use one helper that requests WAL, reads the returned mode, and sets NORMAL only when that mode is `wal`. The helper lives in `src/store/sqlite/`.

Alternative: set NORMAL unconditionally. That is one line shorter but weakens the no-corruption guarantee on storage without WAL support, such as some network file systems.

### Include the lock databases

The measured gain included them, and each Markdown save commits to a lock database at least twice, once to take the lease and once to release it. Lock rows have no value after a power cut because every owner is dead. See "Locks after a reboot" below.

Alternative: keep locks on FULL. Each lease operation would still wait for the disk.

### Leave rebuild and migration connections alone

`rebuildDatabaseFromReadableRows` in `src/store/db.ts` and the staged copy in `src/extension-root-migration.ts` write in `journal_mode = DELETE`. They then replace or retire the only other copy, so durability matters more than speed. Both runtimes default to FULL there, and this change does not touch them. The rebuilt or migrated file gets NORMAL when Pi next opens it through `configureConnection()`.

The other opens commit no rows, so they also stay as they are: the recovery health check and the rebuild source in `src/store/db.ts`, the snapshot source and write lock in `src/extension-root-migration.ts`, the lease reader in `src/store/session-history-owner.ts`, and `src/store/db-integrity-worker.mjs`.

### No config key

The level is an internal trade-off with a documented effect. A key would be permanent public API.

### Accept the delayed repair for other projects

Startup sync covers the global files, including every project's failure memories, and the project Pi starts in. Search covers all projects. So a lost addition or deletion in another project's `MEMORY.md` stays wrong in search until Pi starts in that project, a memory tool writes to it, or `/memory-sync-markdown` runs. Switching to that project mid-session does not repair it. Lazy mode runs the same sync at the first guarded call.

Pi never copies rows from SQLite to Markdown. The agent could still save a deleted memory again after reading it in a search result.

Three options were considered:

- Accept it and document `/memory-sync-markdown` as the immediate repair. Chosen, because it needs a change shortly before a power cut and the repair already exists.
- Raise the level to FULL for a sync transaction that deletes rows. This costs a flush per deletion and adds level switching. It still does not protect the Markdown deletion, which Pi does not flush.
- Sync every project at startup. Startup sync was limited to the current project because the full sweep made concurrent startups wait on the shared lock database.

## What each crash can lose

**Pi crashes or is killed.** The operating system still holds the committed log pages. Nothing is lost at either level.

**Power cut or OS crash.** SQLite returns to an earlier commit. Commits up to the last checkpoint are safe, because a checkpoint flushes. Later commits survive only if the operating system wrote them out in time. An automatic checkpoint runs at about 1000 log pages, and closing the database normally also runs one. A quiet database can therefore hold unflushed commits for as long as the operating system delays the write. SQLite sets no time limit.

### State inside `sessions.db`

These roll back together, to one commit:

- **Memory rows and sync fingerprints.** The reconcile that follows each save writes both in one transaction. If Markdown is newer than the restored fingerprint, the hashes differ and startup sync runs. If the hashes match, the restored rows are the rows for that content.
- **Session rows, `session_files` and import checkpoints.** One transaction publishes all three for a file. After a rollback the file looks new or changed, and the next import reads it again.
- **Recall counts.** Nothing else records them, so lost updates are gone.

### State outside `sessions.db`

These files can be newer than the database after a power cut:

| State | Effect when SQLite is older |
|---|---|
| Markdown memory files | Startup sync repairs global files and the current project. Other projects wait, as described above. |
| `.memory-ledger.jsonl` and its key and stale marker | None. The ledger is compared with Markdown and its snapshots, never with SQLite. |
| Consolidation checkpoint (in SQLite) and `.overflow-episodes.json` | Pi writes the checkpoint before it publishes Markdown. If the checkpoint is lost, the revision no longer matches and the sweep restarts from the first entry. If Markdown did not change, only the retry count, provider back-off, no-progress count or position goes back. Cost: repeated or earlier model calls. If the episode is already closed, no sweep runs. Pi does not flush the episode file either. |
| `sessions.db.recovery-state.json` | None. It only counts recent failed recoveries. |
| Root-migration marker and staged files | None. Migration finishes on FULL connections before Pi opens the new file with NORMAL. |
| Pi's JSONL session files | Pi indexes them again. Files deleted since then cannot be recovered. If the reboot set the clock back, a surviving "complete" import record can skip automatic imports until the clock passes its time. FULL has the same case. |

### Markdown is not flushed either

Pi publishes Markdown with a rename and does not flush the file or its directory. A power cut can therefore lose a recent save or a recent deletion at any SQLite level. In that case a deleted memory returns in Markdown itself, and startup sync will not remove it.

[INFERENCE] FULL may hide part of this today. On journaling file systems, flushing the SQLite log can also write out earlier renames. NORMAL removes that side effect, so the loss window for Markdown may grow too. No test has measured this.

### Locks after a reboot

A rollback can bring back a lease that its owner had already released. No live owner exists after a power cut, so two owners cannot result. The remaining question is how long a dead lease can block:

- If no process has the recorded PID, the next request takes the lease over at once.
- If the PID was reused, Pi compares process start times and takes over when they differ.
- If the start time is unknown or happens to match, Pi waits until the lease is stale: 15 s for history import, 45 s for consolidation, 5 min for Markdown saves, recovery and migration. On Windows the start-time check stops after 500 ms, and a code comment puts PowerShell's cost at about 1.4 s, so the start time may often be unknown there. On Linux the start time counts from boot, so a match across a reboot is possible. It is more likely in containers, where the same processes start in the same order.
- History import and automatic consolidation first check only the PID and the lease age. A reused PID can delay them by up to 15 s and 45 s, even when the start times differ.
- If the reboot set the clock back, these waits last until the clock passes the recorded time plus the limit.

FULL has the same cases for leases held during the power cut. NORMAL adds leases released shortly before it. During such a wait a Markdown save fails after 5 s with the existing `Memory mutation already in progress` message.

## Resources

The change opens no new connection, timer, lock or child process. Existing close, error and shutdown paths release the connections. If setting the level throws, `openUnchecked()` and the lock `open()` already close the handle before they rethrow.

## Risks / Trade-offs

- [Recent commits lost on a power cut] → Startup sync and history import repair what has a source file. The docs name what stays lost.
- [Another project's memories are outdated in search] → Recorded as a known limitation, with `/memory-sync-markdown` as the repair.
- [Disk ignores flushes] → No SQLite level protects against this fully. On macOS, Node's SQLite uses plain `fsync`, which does not force the drive cache to disk. That is true today with FULL.
- [Commits at checkpoints still pause] → Not addressed. The 4.8 s commit shows that a stalled disk still blocks.
- [Processes on old and new versions share a database] → Safe. The level belongs to each connection, and both use the same WAL format.

## Migration Plan

No data migration. The level takes effect when the updated extension opens the database.

To roll back, release a version that sets `synchronous = FULL` on these connections, or revert the change to return to each runtime's default. The file format does not change, so an older version can open the database at once. A rollback does not restore commits that a power cut has already dropped.
