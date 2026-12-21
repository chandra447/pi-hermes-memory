# Maintenance status and controls

## Why

Users can see why maintenance paused and stop it without abandoning their session. Progress alone cannot distinguish a paused job from a stalled one.

## What Changes

Tier: T2 full. Add /memory-maintenance with status, pause and resume for local automatic work. Show safe counters and reasons, including in sessions without a status line.

## Capabilities

### Modified Capabilities

- `memory-commands`: maintenance inspection and control
- `extension-lifecycle`: registration and disposal

## Impact

Show progress from other Pi processes sharing the index or memory target. Keep pause and resume local so one agent cannot interrupt another.

Full coverage requires make-session-backfill-responsive and make-consolidation-resumable. No persisted user preferences or new dependency.

## Out of scope

Cross-process remote control, pausing live indexing, or interrupting explicit foreground commands.
