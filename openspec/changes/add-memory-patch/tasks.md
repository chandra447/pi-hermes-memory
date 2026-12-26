## 1. Fragment editing (after proposal approval)

- [ ] 1.1 Write the failing single-sentence patch and reload test first. Verify it fails for the absent operation: `npm test -- tests/store/memory-patch.test.ts`.
- [ ] 1.2 Add literal, overlap, prefix, whitespace, deletion, metadata and scope cases, then implement planning on the shared mutation path. Verify: `npm test -- tests/store/memory-patch.test.ts tests/store/memory-store.test.ts`.
- [ ] 1.3 Reproduce each separator case with a fresh reader, then enforce round-trip, scan, duplicate and mode-specific cap checks. Verify: `npm test -- tests/store/memory-patch.test.ts`.
- [ ] 1.4 Inject unrelated and same-entry edits around publication, then implement the retry precondition. Verify final disk, receipt and observer: `npm test -- tests/store/memory-patch.test.ts tests/store/memory-publication.test.ts tests/store/memory-publication-guards.test.ts`.

## 2. Interactive tool

- [ ] 2.1 Test schema, project routing, registration and unchanged maintenance argv before wiring the tool. Verify: `npm test -- tests/tools/memory-tool.test.ts tests/handlers/pi-child-process.test.ts`.
- [ ] 2.2 Document examples, refusal cases and interactive scope in README and the unreleased changelog alongside registration. Verify: `npm run check && npm run check:spec && git diff --check`.
