# Tasks

## 1. Maintenance status and controls

- [x] 1.0 Write failing two-process tests for remote progress, local-only pause, owner expiry and replacement. Verify: `npm test -- tests/handlers/maintenance-status-process.test.ts` (expect failure before implementation).

- [x] 1.1 Write failing tests for cold status, repeated pause and resume and invalid arguments. Verify: `npm test -- tests/index.test.ts` (expect failure before implementation).
- [x] 1.2 Wire local pause gates and progress snapshots; test live and explicit work, budget preservation, and no storage access before initialization. Verify: `npm test -- tests/index.test.ts tests/handlers/session-backfill.test.ts tests/handlers/auto-consolidate.test.ts`.
- [x] 1.3 Render sanitized status, test headless fallback, replacement and disposal, and document controls in commands.mdx. Verify: `npm test -- tests/index.test.ts`.
- [x] 1.3a Read generation-scoped progress without exposing identifiers or controlling remote owners. Verify: `npm test -- tests/handlers/maintenance-status-process.test.ts tests/index.test.ts`.
- [x] 1.4 Check capability mapping, SDK compatibility and types. Verify: `npm run check && npm run check:min-sdk && npm run check:spec`.
