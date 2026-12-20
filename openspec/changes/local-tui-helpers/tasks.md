## 1. Failing tests

- [x] 1.1 Add helper tests for width, truncation, slicing, wrapping, key matching, Kitty decoding, grapheme-safe input, and manifest metadata, plus modal and expanded renderer compatibility tests. Verify with `npm test -- tests/tui-compat.test.ts tests/handlers/skills-command.test.ts tests/tools/shared-output-view.test.ts` (fails before implementation).

## 2. Local helpers and wiring

- [x] 2.1 Implement the local text, key, and input helpers and switch the skills command and shared output view to them, including optional host UI capabilities. Verify with `npm test -- tests/tui-compat.test.ts tests/handlers/skills-command.test.ts tests/tools/shared-output-view.test.ts` and `npm run check`.

## 3. Dependency removal and verification

- [x] 3.1 Remove the terminal UI peer and development dependencies, update the lockfile, and add the changelog entry. Verify with `npm run check:min-sdk` and `npm run check:production`, and confirm `grep -rn "pi-tui" src package.json` prints nothing.
- [x] 3.2 Validate the spec change and code map. Verify with `npm run check:spec`.
