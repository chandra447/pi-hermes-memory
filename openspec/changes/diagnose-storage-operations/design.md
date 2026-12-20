## Context

Readiness runs before a guarded tool's execute function. Measuring only SQL would hide that wait.

## Goals / Non-Goals

Report elapsed time and completion status locally. Do not log input, memory text, paths, error strings or user-controlled labels.

## Decisions

Use a fixed set of registered storage tool names. Start a monotonic clock before initialization only if timing is enabled. Distinguish returned failures and rejections from success. Reuse the existing stderr format. A logging failure must preserve the original result or rejection.

## Risks / Trade-offs

Concurrent output can interleave. Avoid request identifiers because they can contain user data. Keep labels low cardinality.

## Migration Plan

Add isolated tests for timing, redaction and failure propagation. Remove the instrumentation to roll back.
