Tier T2 full. Capability `extension-lifecycle`.

## Out of scope

Command handlers, anchor searches, persistent logs and remote reporting.

## Why

A slow first search can include database initialization and indexing. Existing phase logs omit the total time a caller waited and whether the tool failed.

## What Changes

Add local elapsed time and outcome for guarded storage tool calls under `PI_TIMING=1`. Keep the current tool schema, output and defaults. Exclude command handlers, anchor-only session search, network export and persistent logs.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `extension-lifecycle` adds bounded labels to the existing timing output.

## Impact

The guarded Pi tool wrapper and lifecycle timing helper change. No dependency or storage migration.
