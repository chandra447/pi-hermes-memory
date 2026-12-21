# Recoverable overflow sweeps

## Why

An interrupted automatic merge can resume without repeating committed edits or showing duplicate warnings. A killed subprocess currently leaves uncertain writes and consumes the cooldown.

## What Changes

Tier: T2 full. **BREAKING**: policy-only automatic sweeps always use bounded proposal batches, even with consolidationChunking false. Only terminal outcomes consume cooldown. Preserve manual and cap-enforced behavior.

## Capabilities

### Modified Capabilities

- `consolidation`: separate automatic sweep policy, recovery and reporting

## Impact

Coordinate automatic sweeps across agents. A competing session observes progress silently instead of starting another model request. A successor can take over abandoned work without accepting edits from the former owner.

Reuse SQLite metadata and atomic Markdown replacement. Existing episodes need no user migration. More model calls are possible; cap attempts and elapsed time.

## Out of scope

Changing memory limits, the entry delimiter, manual transport, or the configured timeout default.
