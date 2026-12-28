# Design: Exclude tool output from auto-capture

## Approach

Background review, session flush and correction capture all build their conversation with `collectMessageParts` in `src/handlers/message-parts.ts`. It skips messages whose role is `toolResult` before extracting text, so they take no slot in a recent-message window and do not count toward review's four-part minimum.

## Decision: all tool output, not only memory tools

Filtering by tool name would keep `bash` output, and `cat MEMORY.md` or a database query prints the same deleted text as `memory_search`. Errors from other tools are lost to these prompts as a result. The user's and agent's own words about a failure are still read.

## Resources and compatibility

Pure synchronous filtering: no resource, timer, child process, storage or configuration change. Session indexing and `session_search` still cover tool output.
