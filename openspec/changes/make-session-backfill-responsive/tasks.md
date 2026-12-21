# Tasks

## 1. Responsive session history

- [x] 1.0 Write failing multi-process tests for five concurrent starts, live writes during discovery, owner death, simultaneous takeover and stale publication. Verify: `npm test -- tests/handlers/session-backfill-process.test.ts` (expect failure before implementation).

- [x] 1.1 Write failing tests for a blocked discovery, lazy first search and 101-file continuation. Verify: `npm test -- tests/handlers/session-backfill.test.ts tests/lazy-startup.test.ts` (expect failure before implementation).
- [x] 1.2 Defer preflight, stream and yield on skipped files, reuse newest-first candidates, and measure responsiveness with 10,000 synthetic files and a foreground heartbeat. Verify: `npm test -- tests/handlers/session-backfill.test.ts tests/store/session-indexer.test.ts`.
- [x] 1.3 Coordinate manual and startup ownership, distinct roots, damaged candidates, interruption, restart, lease contention and bounded shutdown; test each scenario. Verify: `npm test -- tests/handlers/index-sessions.test.ts tests/handlers/session-backfill.test.ts tests/maintenance-resume.test.ts`.
- [x] 1.4 Remove first-use join, surface partial coverage on empty and populated searches, test clearing progress and document migration in sessions.mdx. Verify: `npm test -- tests/lazy-startup.test.ts tests/tools/session-search-tool.test.ts`.
- [x] 1.4a Fence file publication and completion by generation and reuse compatible owner results before scanning. Verify: `npm test -- tests/handlers/session-backfill-process.test.ts tests/store/session-indexer.test.ts`.
- [ ] 1.5 Check capability mapping, SDK compatibility and types. Verify: `npm run check && npm run check:min-sdk && npm run check:spec`.
