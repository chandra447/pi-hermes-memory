# Responsive session history

## Why

People can start working before history discovery finishes and see when search covers only part of their history. Today startup checks the directory synchronously, and lazy first use joins the pass.

## What Changes

Tier: T2 full. **BREAKING**: first lazy SQLite search may return partial results. Move discovery off startup, continue bounded passes and share compatible manual imports.

## Capabilities

### Modified Capabilities

- `session-indexing`: deferred discovery, progress and continuation
- `extension-lifecycle`: first use no longer waits for history
- `session-search`: explicit incomplete coverage

## Impact

Coordinate discovery across Pi processes sharing an index. Followers can search and index live messages while another session imports history. An eligible follower resumes interrupted work.

Existing indexes and checkpoints remain usable. Consumers needing complete results must wait for completion and repeat the search. More background disk reads are possible.

## Out of scope

Changing JSONL, retention, anchor search or memory snapshots.
