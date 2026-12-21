## 1. Failing tests

- [x] 1.1 Add helper tests for width, truncation, slicing, wrapping, key matching, Kitty decoding, grapheme-safe input, and manifest metadata, plus modal, expanded renderer, and real Pi TUI compatibility tests. Verify with `npm test -- tests/tui-compat.test.ts tests/handlers/skills-command.test.ts tests/tools/shared-output-view.test.ts` (fails before implementation).
- [x] 1.2 Add differential oracle tests against the upstream terminal UI package covering width tables, emoji, ANSI/OSC 8 text, key encodings, Kitty decoding, fuzzy matching, and input editing. Verify with `npm test -- tests/tui-compat.test.ts`.

## 2. Local helpers and wiring

- [x] 2.1 Implement the local text, key, and input helpers and switch the skills command and shared output view to them, including optional host UI capabilities. Verify with `npm test -- tests/tui-compat.test.ts tests/handlers/skills-command.test.ts tests/tools/shared-output-view.test.ts` and `npm run check`.

## 3. Dependency removal and verification

- [x] 3.1 Remove the runtime and peer dependencies on the terminal UI package, keep it only as a development test oracle, update the lockfile, and add the changelog entry. Verify with `npm run check:min-sdk` and `npm run check:production`, and confirm no `src/` file imports the removed package.
- [x] 3.2 Validate the spec change and code map. Verify with `npm run check:spec`.
