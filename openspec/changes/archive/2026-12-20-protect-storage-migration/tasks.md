# Tasks

## 1. Typed migration outcomes and scoped lease

- [x] 1.1 Add failing tests in `tests/extension-root-migration-reliability.test.ts` for: abort during backup/retirement releases the lease and a following migration succeeds from retryable recovery; lease timeout under injected clock reports the existing already-in-progress message with `retryable: true`; a file-only legacy root opens no lock database; retryable writer/lock/I/O/partial/rollback failures carry distinct non-empty `code` and `retryable: true`; concurrent successor/concurrent destination conflicts carry `code: "manual-recovery"`, `retryable: false` and preserve both generations. Verify: `npx tsx --test tests/extension-root-migration.test.ts` (new tests fail before implementation).

- [x] 1.2 Rework `src/extension-root-migration.ts` to scope the migration lease with Effect (`Effect.fn`, `Clock`/`Effect.sleep`, `acquireRelease`), add optional `signal`, `now`, `setTimeoutFn`, `clearTimeoutFn` options and `withTimeSeams`/`runAbortable`, skip the lease database when no database generation/pending recovery needs it, and add typed `code`/`retryable` fields to every critical `sessions.db` failure while preserving existing messages and counters. Verify: `npx tsx --test tests/extension-root-migration.test.ts` and `npm run check`.

- [x] 1.3 Add failing tests in `tests/handlers/sync-markdown-memories-reliability.test.ts` that a startup critical migration failure rejects with `sessions.db migration failed: ` plus the typed failure, does not call `onMigrationSucceeded` or sync, and succeeds on retry after the injected failure is removed. Verify: `npx tsx --test tests/handlers/sync-markdown-memories.test.ts` (new tests fail before implementation).

- [x] 1.4 Replace the startup `Error` in `src/handlers/sync-markdown-memories.ts` with a `Data.TaggedError` carrying `failure`, `code`, `retryable` and the existing message prefix; keep `onMigrationSucceeded` and sync ordering unchanged. Verify: `npx tsx --test tests/handlers/sync-markdown-memories.test.ts` and `npm run check`.

## 2. Interrupted database recovery and retryable rollback

- [x] 2.1 Add failing tests in `tests/extension-root-migration-reliability.test.ts` for: an interrupted retirement with a manifest marker restores the legacy generation and migrates its WAL data; an interrupted raw-generation publication with one owned destination file removes only that file, restores legacy and republishes all files; a concurrent legacy or destination successor makes recovery `manual-recovery` and preserves both plus the retirement directory; a complete owned publication with marker/staging/retirement finalizes and removes owned artifacts; an old marker without a manifest keeps conservative finalize-or-manual behavior; rollback restoration failure on a free legacy path returns retryable `rollback-incomplete`, preserves artifacts, and succeeds on retry; a rollback that exceeds the 2000 ms cleanup budget under an injected clock returns retryable failure and succeeds on retry. Verify: `npx tsx --test tests/extension-root-migration.test.ts` (new tests fail before implementation).

- [x] 2.2 Implement the atomically written versioned JSON marker manifest in `src/extension-root-migration.ts` (record staging/retirement names and owned destination identities before publish), manifest-based recovery before staging (restore free legacy paths, remove only owned destination files, clean owned stale staging/retirement, finalize complete owned publications, preserve unowned conflicts), old-marker fallback, and bounded rollback restoration with additive `restoreDatabaseFile` seam and 2000 ms Clock-checked cleanup budget. Verify: `npx tsx --test tests/extension-root-migration.test.ts` and `npm run check`.

## 3. Atomic resumable legacy file moves

- [x] 3.1 Add failing tests in `tests/extension-root-migration-reliability.test.ts` for: injected cross-device copy writing a partial temp then throwing leaves no destination path, removes temp, keeps source and records a warning, then succeeds on retry; a `.pi-hermes-migration-<pid>-<uuid>.tmp` from a dead PID is removed on retry and not counted as an existing destination; a recursive merge interrupted after one file completes on retry and removes emptied legacy directories; existing destination files are never overwritten; a live-owner temporary is preserved; an injected unsupported hard-link error falls back to rename when the destination is absent and otherwise preserves source with a retryable warning. Verify: `npx tsx --test tests/extension-root-migration.test.ts` (new tests fail before implementation).

- [x] 3.2 Implement temp-copy + no-overwrite `link` publication + temp/source cleanup for `EXDEV` moves, stale temp cleanup in touched target directories, and additive `copyFile`/`renameFile` seams in `src/extension-root-migration.ts`. Verify: `npx tsx --test tests/extension-root-migration.test.ts` and `npm run check`.

## 4. Atomic retryable project memory writes

- [x] 4.1 Add failing tests in `tests/project-memory-migration-reliability.test.ts` for: injected write/rename failure leaves existing destination bytes and legacy file unchanged, removes the temp, records a typed retryable failure naming the project, and a retry merges legacy-only entries once; a `.pi-hermes-migration-<pid>-<uuid>.tmp` from a dead PID is removed even when the destination already has all entries, while a live-owner temporary is preserved; one failing project does not prevent a valid project from copying/merging. Verify: `npx tsx --test tests/project-memory-migration.test.ts` (new tests fail before implementation).

- [x] 4.2 Implement temp-file + atomic rename writes, stale temp cleanup, additive `failures` with `project`/`source`/`target`/`code`/`retryable`/`message` (preserving `warnings` and counters), and optional rename/unlink seams in `src/project-memory-migration.ts`. Verify: `npx tsx --test tests/project-memory-migration.test.ts` and `npm run check`.

## 5. Isolated retryable Markdown sync and command reporting

- [x] 5.1 Add failing tests in `tests/handlers/sync-markdown-memories-reliability.test.ts` for: a first-attempt reconcile failure retried once succeeds with no failure recorded and writes the fingerprint; a persistent scope failure stops at 2 attempts, records a retryable failure with `scope`/`target`/`project`/`file`/`code`/`attempts`/`message`, leaves that scope's prior rows and fingerprint and imports other scopes, and a later sync repairs it with no duplicates; an unreadable file path records `read-error` without aborting another project scope; a lock acquisition failure records one `lock-error` with `attempts: 1`; `/memory-sync-markdown` with one failed and one successful scope notifies error severity with `❌ Markdown sync failed:`, failure count, first failure and retry guidance, keeps successful rows, and omits completion-success text. Verify: `npx tsx --test tests/handlers/sync-markdown-memories.test.ts` (new tests fail before implementation).

- [x] 5.2 Implement independent per-scope attempts in `src/handlers/sync-markdown-memories.ts` under `withMarkdownMutationLock`, at most one retry for read/reconcile failures, no inline retry for lock failures, additive `failures` with the existing warning text preserved, partial-failure command notification, and unchanged degraded/FTS warning behavior. Verify: `npx tsx --test tests/handlers/sync-markdown-memories.test.ts` and `npm run check`.

## 6. PI_TIMING diagnostics

- [x] 6.1 Add an integrated test in `tests/extension-root-migration-reliability.test.ts` for `PI_TIMING=1` logging `migration.database`, `migration.files`, `project-migration.sweep` and `sync.markdown` with results/errors preserved (capturing stderr), and for disabled timing logging no migration/sync timing lines. Verify: `npx tsx --test tests/extension-root-migration-reliability.test.ts`.

- [x] 6.2 Wrap the executed phases with `measureLifecycle`/`measureLifecycleSync` using those labels in `src/extension-root-migration.ts`, `src/project-memory-migration.ts` and `src/handlers/sync-markdown-memories.ts`; add no content or paths to timing lines. Verify: `npx tsx --test tests/extension-root-migration.test.ts tests/project-memory-migration.test.ts tests/handlers/sync-markdown-memories.test.ts tests/lifecycle-timing.test.ts` and `npm run check`.

## 7. Guardrails and release notes

- [x] 7.1 Add a guardrail assertion in `tests/handlers/sync-markdown-memories-reliability.test.ts` that a successful normal sync makes one attempt per scope with no timing/retry delay and no failure entries, and in `tests/extension-root-migration-reliability.test.ts` that a no-op migration does no database/lease work. Verify: `npx tsx --test tests/extension-root-migration.test.ts tests/handlers/sync-markdown-memories.test.ts` and `npx tsx --test tests/lazy-startup.test.ts`.

- [x] 7.2 Run the Pi loader benchmark against this checkout and the base commit on the same machine; the median load time must stay within +15% of the base. Verify: `node scripts/benchmark-pi-loader.mjs . 5` (both checkouts) and `npm run check`.

- [x] 7.3 Hand the user-visible retry/recovery and partial-sync failure notes to the maintainer-owned `CHANGELOG.md` update (main owns CHANGELOG). Verify: notes supplied in final report.

- [x] 7.4 Confirm the OpenSpec change and repo gates pass for the touched specs and files. Verify: `npm run check:spec`.
