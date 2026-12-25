## 1. Ledger and retention

- [x] 1.1 Add failing tests for ack/remove records, failed mutations recording nothing, rotation, and
      removal-aware retention. Verify with `npm test -- tests/store/entry-ledger.test.ts
      tests/store/memory-ledger-retention.test.ts`.
- [x] 1.2 Record the planned before/after diff after the verified read and feed recorded removals to
      absent-entry retention. Verify with `npm run check` and `npm test --
      tests/store/recovery-orphans.test.ts tests/store/memory-publication-guards.test.ts`.

## 2. Reconcile report

- [x] 2.1 Add failing reconciliation and command-report tests. Verify with `npm test --
      tests/store/memory-reconcile.test.ts tests/handlers/reconcile-memory.test.ts`.
- [x] 2.2 Implement the read-only scan, classification, archive lookup, and `/memory-reconcile`.
      Verify with `npm run check` and the tests from 2.1.
