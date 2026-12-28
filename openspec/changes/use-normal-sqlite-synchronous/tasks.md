Run every command from the repository root. Existing assertions stay unchanged. The power-loss tests copy or cut database files in a temporary directory. They simulate a rollback and do not test real hardware.

## 1. Sync level

- [ ] 1.1 Add `tests/store/db-durability.test.ts` with failing tests that `synchronous` is 1 on an open `sessions.db` connection, on an open lock-database connection, and on `sessions.db` after corruption recovery. Verify on Node: `npm test -- tests/store/db-durability.test.ts` fails with 2 instead of 1 in each. On macOS Bun already reports 1, so it cannot show the failure.
- [ ] 1.2 In the same file, add a failing test that a connection whose WAL request returns another journal mode is not set to NORMAL. Use a stub connection. Verify: `npm test -- tests/store/db-durability.test.ts` fails because the helper does not exist.
- [ ] 1.3 Add the shared helper in `src/store/sqlite/` and call it from `configureConnection()` in `src/store/db.ts` and `open()` in `src/store/atomic-lock-coordinator.ts`. Keep `busy_timeout` first. Do not change the rebuild or migration connections. Verify: `npm run check && npm test -- tests/store/db-durability.test.ts tests/store/db.test.ts tests/store/atomic-lock-coordinator.test.ts`.
- [ ] 1.4 Add a "Changed" entry under `[Unreleased]` in `CHANGELOG.md`: saves and imports wait for the disk less often, and a power cut may lose the last few. Do not claim that it fixes freezes. Verify: `git diff origin/main -- CHANGELOG.md` shows additions only inside `[Unreleased]`.

## 2. Crash behavior

- [ ] 2.1 Add a test that a child process commits a row, is killed before it closes the database, and the row is present at the next open. Verify: `npm test -- tests/store/db-durability.test.ts`.
- [ ] 2.2 Add a test that copies an open database with its log, cuts the end off the copied log at several lengths, and finds an unbroken run of commits and `quick_check` = `ok` each time. Verify: `npm test -- tests/store/db-durability.test.ts`.
- [ ] 2.3 Add tests that restore an older database copy under newer Markdown. Cover a lost addition and a lost deletion in the global files and in the current project, a lost addition and deletion in another project that stay wrong until that project is synced or a memory tool writes to it, and recall counts that keep their older values. Verify: `npm test -- tests/store/db-durability.test.ts`.
- [ ] 2.4 Add a test that restores a database copy from before a session was indexed, runs an incremental import, and finds the session's messages. Verify: `npm test -- tests/store/db-durability.test.ts`.
- [ ] 2.5 Update "SQLite details" in `website/content/storage.mdx` with the sync level, what a Pi crash and a power cut can lose, and `/memory-sync-markdown` as the repair for other projects. Verify: `npm --prefix website ci && npm --prefix website run build`.

## 3. Integration checks

- [ ] 3.1 Run the callers' tests. Verify: `npm test -- tests/store/session-history-owner.test.ts tests/store/markdown-mutation-lock.test.ts tests/handlers/sync-markdown-memories.test.ts tests/handlers/session-backfill-process.test.ts tests/handlers/consolidation-process.test.ts tests/extension-root-migration.test.ts tests/integration/corruption-recovery-integration.test.ts`.
- [ ] 3.2 Run the new tests on Bun. Verify: `bun test tests/store/db-durability.test.ts`.
- [ ] 3.3 Validate the change. Verify with Node 22.20 or newer: `npm run check:spec`.
