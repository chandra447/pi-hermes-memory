Tier T2 full. Capabilities `extension-lifecycle` and `skills`.

## Out of scope

Replacing the host's terminal UI, restyling interactive screens, changing tool output text, and changing behavior on hosts that still provide the legacy terminal UI package.

## Why

The extension fails to load on oh-my-pi 19 because the host no longer provides `@earendil-works/pi-tui`, so every memory, search, and skills feature is lost. Loading must not depend on that module.

## What Changes

Remove every import of `@earendil-works/pi-tui` from `src/` and remove the peer dependency on it. Keep it only as a development test oracle, never imported by runtime code. Replace the used text width, truncation, wrapping, fuzzy matching, key matching, and single-line input helpers with local code that keeps the old behavior, including exact terminal width tables, Kitty CSI-u key encodings, grapheme-safe editing, word editing, undo and yank, and OSC 8 continuity across wraps. Render tool results and the `/memory-skills` manager as plain row objects, use host `requestRender` and `size` capabilities only when present, reuse the host key hint when available with a local styled fallback, and remove overlay positioning options the new host does not accept.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `extension-lifecycle` adds host compatibility and tool result row rendering requirements.
- `skills` adds skills manager key encoding, input editing, and optional host UI capability requirements.

## Impact

Package manifest and lockfile, a local helper module owned by `extension-lifecycle`, the `/memory-skills` modal, and tool result rendering. No storage, tool schema, command surface, or configuration change. Not BREAKING.
