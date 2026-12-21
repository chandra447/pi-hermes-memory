# Tasks

## 1. Recoverable overflow sweeps

- [x] 1.0 Write failing process tests for simultaneous triggers, disjoint targets, killed owners, stale owners, manual observation and concurrent writes. Verify: `npm test -- tests/handlers/consolidation-process.test.ts` (expect failure before implementation).

- [x] 1.1 Write failing tests for duplicate reports, cancellation, contention and both crash windows. Verify: `npm test -- tests/handlers/auto-consolidate.test.ts tests/store/memory-store.test.ts` (expect failure before implementation).
- [x] 1.2 Separate safe automatic proposals from legacy commands, test tool isolation, oversize entries, adaptive sizing, overrides, refusal, unknown termination and bounded retries with a controlled clock. Verify: `npm test -- tests/handlers/auto-consolidate.test.ts`.
- [x] 1.3 Add intent reconciliation and atomic revision checks; test changed stores, unsafe edits, lost leases, unavailable metadata and no-op exhaustion. Verify: `npm test -- tests/store/memory-store.test.ts tests/handlers/auto-consolidate.test.ts`.
- [x] 1.4 Wire owned cancellation, cooldown, single diagnostics and recovery on upgrade; document automatic versus manual behavior in configuration.mdx. Verify: `npm test -- tests/index.test.ts tests/handlers/auto-consolidate.test.ts`.
- [x] 1.4a Serialize owner replacement with publication, fence stale callbacks and expose active progress without duplicate model calls. Verify: `npm test -- tests/handlers/consolidation-process.test.ts tests/handlers/auto-consolidate.test.ts`.
- [x] 1.5 Check capability mapping, SDK compatibility and types. Verify: `npm run check && npm run check:min-sdk && npm run check:spec`.
