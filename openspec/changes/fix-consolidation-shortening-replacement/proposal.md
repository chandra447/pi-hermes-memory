## Why

Automatic policy-only overflow consolidation currently rejects every shortening replacement of a multi-unit entry, so over-goal stores can never shrink and the sweep keeps repeating the same failure after each cooldown.

Tier: mini. Capabilities: `consolidation`, `memory-store`. Not breaking.

## What Changes

- Allow automatic overflow consolidation to commit shorter rewrites of exact presented whole entries without requiring verbatim sibling sentences or lines, keeping one rewritten copy per project scope for failure entries; manual replace and atomic mutation plans keep the whole-entry loss guard.
- Surface the commit rejection reason, such as a content-scan or duplicate error, in a sweep note while keeping the sanitized invalid-proposal warning.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `memory-store`: scope "Whole-entry replacement validation" to manual replace and atomic mutation plans, exempting automatic overflow consolidation.

## Impact

- **Code**: `src/store/memory-store.ts`, `src/handlers/consolidation-sweep.ts`.
- **Tests**: `tests/store/memory-store.test.ts`, `tests/handlers/auto-consolidate.test.ts` gain regression coverage.

## Out of scope

- Removing the whole-entry loss guard from manual replace, `memory_replace`, or atomic mutation plans.
- Changing consolidation prompts, batch sizing, timeouts, storage formats, or manual consolidation.
