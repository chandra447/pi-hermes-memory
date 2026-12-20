## Context

oh-my-pi 19 replays the host module allowlist and refuses any extension that imports `@earendil-works/pi-tui`; the component API was replaced by reactive nodes and plain row objects. The extension only used a small set of text, fuzzy, key, and input helpers plus the `Text` renderer for expanded tool results, so the behavior can stay inside the extension without depending on the host's terminal UI package.

## Goals / Non-Goals

**Goals:** load and register the complete extension surface when the host supplies no separate terminal UI package; keep text measurement, truncation, wrapping, fuzzy matching, key matching, and search input behavior; keep tool result rows padded and styled; keep `/memory-skills` working on old and new keyboard protocols and Unicode text.

**Non-Goals:** replacing the host terminal UI, supporting every key binding in the old terminal library, or changing tool result text and configuration.

## Decisions

- One local module `src/tui-compat.ts` owns the helpers and the minimal `RowsView` contract. It is mapped to `extension-lifecycle` because it is shared by the skills manager and shared tool result views.
- Text helpers follow the previous library's behavior: grapheme clusters, wide characters, combining marks, ANSI sequences (CSI, OSC, APC), three-column tabs, ellipsis resets, word wrapping, and active SGR state carried across wrapped lines.
- Key matching handles legacy sequences, xterm modifyOtherKeys, and Kitty CSI-u sequences, including shifted letters, lock bits, and functional keys. The skills modal decodes Kitty printable characters before direct key comparisons.
- Cursor movement, forward/backspace deletion, and search input insertion operate on grapheme clusters so split surrogate pairs cannot occur.
- Tool result rows and the skills modal are plain `{ render(width), invalidate() }` objects, which both hosts accept. The skills modal calls `requestRender` and `size` optionally and falls back to the terminal row count or a default height.
- The hidden-expanded hint is derived locally (`ctrl+o` + description) because the new host no longer exports the old key-hint helper. Overlay positioning options are removed because the new host only accepts the overlay flag.
- No resources are acquired beyond ordinary in-memory objects; nothing needs release on error, interruption, or shutdown.

## Risks / Trade-offs

Local width and key code can drift from future terminal behavior, so edge cases are covered by focused helper tests. The extension keeps only the key and input subset it uses, which keeps startup cost small.

## Migration Plan

No stored data or configuration migration. Removing the package dependency changes installation peers only. Roll back by reverting the change; the extension returns to requiring the old host module.
