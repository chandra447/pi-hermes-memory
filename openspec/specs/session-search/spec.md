# session-search Specification

## Purpose
The `session_search` tool searches past Pi sessions, either from the indexed session store with bounded snippets (legacy mode) or directly from session JSONL files with a Markdown request returning compact line-range anchors (opt-in anchor mode).

## Requirements

### Requirement: Legacy tool registration and parameters
The extension SHALL register `session_search` in legacy mode by default with label `Session Search`, required string `query`, optional string `project`, optional `role` enum of `user` or `assistant`, optional numeric `limit` with schema bounds 1 to 20, optional numeric `snippetChars` with schema bounds 100 to 4000, and a result renderer; the parameter schema SHALL NOT include `markdown`.

#### Scenario: Default registration
- **WHEN** the session search tool is registered without a variant option
- **THEN** its schema contains `query`, `limit`, and `snippetChars`
- **AND** the schema does not contain `markdown`
- **AND** `limit` declares minimum 1 and maximum 20

#### Scenario: Renderer is registered in both variants
- **WHEN** legacy or anchor mode registers `session_search`
- **THEN** the tool has a render function attached

### Requirement: Anchor mode tool registration
The extension SHALL register the anchor variant of `session_search` when configured with variant `anchors`, accepting only a required string `markdown`, registering a custom renderer, and describing the scalar fields `from`, `to`, `cwd`, `limit`, the list sections `all`, `any`, `exclude`, and the plain-text output format `count`, optional `message`, and `path:startLine-endLine` anchors with a short reason.

#### Scenario: Anchor schema is markdown-only
- **WHEN** the tool is registered with variant `anchors`
- **THEN** its schema contains `markdown` and not `query`
- **AND** its description documents all/any/exclude semantics and the plain-text anchor output

#### Scenario: Empty markdown rejected
- **WHEN** anchor mode executes with an empty markdown string
- **THEN** the result has `success: false` and message `markdown is required`

### Requirement: Legacy query validation and empty index handling
The extension SHALL reject an absent or whitespace-only query with `success: false` and message `query is required`, and SHALL reject a search when zero session messages are indexed with `success: false` and message `No sessions indexed yet. Run /memory-index-sessions to import past sessions.`

#### Scenario: Blank query
- **WHEN** legacy `session_search` is called with a blank query
- **THEN** the result has `success: false` and text `query is required`

#### Scenario: No indexed messages
- **WHEN** legacy `session_search` is called with a valid query but the index has no messages
- **THEN** the result has `success: false` and the `/memory-index-sessions` guidance message

### Requirement: Legacy limit and snippet clamping
The extension SHALL convert finite `limit` values to integers by flooring, clamp them to 1 through 20, and use 10 when `limit` is omitted or not finite; it SHALL convert finite `snippetChars` values to integers by flooring, clamp them to 100 through 4000, and use 1200 when `snippetChars` is omitted or not finite.

#### Scenario: Negative and fractional limits clamp
- **WHEN** `limit` is `-1`
- **THEN** one result is returned
- **WHEN** `limit` is `2.9`
- **THEN** at most two results are returned

#### Scenario: Non-finite snippet sizes use the default
- **WHEN** `snippetChars` is `NaN` or `Infinity`
- **THEN** the effective snippet size is 1200
- **WHEN** `snippetChars` is `999999999`
- **THEN** the effective snippet size is 4000

### Requirement: Legacy session search filtering and ordering
The legacy search operation SHALL accept optional exact `project`, exact `role`, and ISO timestamp `since` lower-bound filters applied to every query path, SHALL order results by message timestamp descending, apply the requested limit, and return session id, project, role, content, timestamp, and snippet equal to the message content; the `session_search` tool exposes `query`, `project`, `role`, `limit`, and `snippetChars` and does not expose `since`.

#### Scenario: Search returns session metadata
- **WHEN** a matching message is indexed
- **THEN** the result has the session id, project, role, timestamp, and non-empty snippet

#### Scenario: Filters and ordering
- **WHEN** the search operation is called with project, role, since, and limit options
- **THEN** every result satisfies all filters, results are newest-first, and at most `limit` results are returned

### Requirement: Legacy full-text query normalization
The extension SHALL apply the memory-search full-text normalization rules: explicit uppercase `OR`/`AND`/`NOT`/`NEAR` queries keep raw operator syntax with quotable hyphenated barewords double-quoted and deliberate syntax untouched; natural-language queries preserve quoted phrases, drop lowercase connectors and stop words, and join remaining quoted terms with spaces; a query producing no terms SHALL use a scoped literal substring search over raw non-connector terms, retaining stop words.

#### Scenario: Lowercase connectors ignored
- **WHEN** the query is `gpu and issue`
- **THEN** a message containing `gpu timeout issue` is returned

#### Scenario: Quoted phrase preserved
- **WHEN** the query is `"memory search"`
- **THEN** every returned message contains the literal phrase `memory search`

#### Scenario: All-stop-word query reaches literal fallback
- **WHEN** the query is `the and or`
- **THEN** matching messages containing `the` are returned

#### Scenario: Operator query with hyphenated term does not throw
- **WHEN** the query is `alpha OR policy-only`
- **THEN** matching messages including `policy-only` are returned

#### Scenario: Column-filtered phrase with hyphen stays valid
- **WHEN** the query is `content:"alpha policy-only mode" OR beta`
- **THEN** matching messages are returned without throwing

### Requirement: Legacy query broadening and parse recovery
The extension SHALL retry a missed multi-term natural-language query as an OR query; when an explicit-operator query fails to parse it SHALL retry natural-language terms and then a natural-language OR query before falling back to a literal substring search; any non-operator query still without full-text results SHALL use the scoped literal substring fallback; a valid explicit-operator query that matches nothing SHALL NOT be broadened.

#### Scenario: Exact and OR broadening
- **WHEN** the query is `gpu issue`
- **THEN** a message containing `gpu timeout issue` is returned
- **WHEN** the query is `name identity Naruto`
- **THEN** a message containing `Naruto` is returned through the OR fallback

#### Scenario: Explicit operator query is not broadened
- **WHEN** the query is `Prisma AND nonexistent`
- **THEN** no results are returned

#### Scenario: Valid operator query works
- **WHEN** the query is `Prisma OR gpu`
- **THEN** messages matching either side are returned

#### Scenario: Malformed operator words recover
- **WHEN** the query is `DO NOT USE FIND /`
- **THEN** a message containing `find /` is returned

#### Scenario: Malformed queries and unmatched quotes do not throw
- **WHEN** the query is `AND OR NOT` or `issue "timeout`
- **THEN** the search returns an array without throwing

### Requirement: Full-text CJK and token matching in sessions
The extension SHALL make pure CJK substrings of three or more characters and normal English tokens match session messages through full-text search.

#### Scenario: CJK full-text match
- **WHEN** a message contains `设备清单包含 NAS 和备份策略` and the query is `设备清单`
- **THEN** the message is returned
- **WHEN** the query is `NAS`
- **THEN** the message is returned

### Requirement: Session literal substring fallback
The extension SHALL use a scoped literal substring fallback whenever a non-operator query yields no full-text results, including single-term, one- or two-character, CJK, and non-CJK queries and post-OR misses; literal terms are the raw query terms with lowercase connectors dropped and stop words retained; `\`, `%`, and `_` are escaped; results preserve project, role, since, timestamp-descending order, and limit.

#### Scenario: Chinese-only substring reaches literal fallback
- **WHEN** a message contains `已经开始执行探索任务了` and the query is `执行`
- **THEN** the message is returned

#### Scenario: Reference parser preserves filters in literal fallback
- **WHEN** the query is `执行` with project, role, since, and limit filters
- **THEN** the single returned message satisfies all filters and is the newest matching message

#### Scenario: Non-CJK short term reaches literal fallback
- **WHEN** a query of fewer than three non-CJK characters misses full-text matching but occurs as a literal substring
- **THEN** the literal fallback returns the matching message

### Requirement: Literal fallback wildcard escaping
The extension SHALL escape backslash, percent, and underscore characters in literal fallback LIKE patterns and SHALL match each term as a substring OR-ed across terms.

#### Scenario: Percent is matched literally
- **WHEN** the query is `%` and one message contains `100%` while another has no percent sign
- **THEN** every returned message contains `%`

### Requirement: Legacy result formatting and snippet truncation
The extension SHALL format matches as header `Found <N> results for "<query>":` followed by blank-line-separated blocks containing `---`, `📅 <date> | 📁 <project> | <role label>`, and the snippet; dates use `en-US` short month, numeric day, numeric year; role labels are `👤 User` and `🤖 Assistant`; snippets longer than `snippetChars` are cut to that length plus `\n... (truncated, <total> chars total — refine the query or increase snippetChars)` and counted in `truncatedCount`.

#### Scenario: Oversized single snippet truncates with original length
- **WHEN** one matching message is 6,000,007 characters and `snippetChars` is default
- **THEN** output includes `truncated` and `6000007 chars total` and `truncatedCount` is 1

#### Scenario: snippetChars override bounds output
- **WHEN** `snippetChars` is 2000 and a message is 10,007 characters
- **THEN** output mentions `10007 chars total` and stays under 3,000 characters

### Requirement: Legacy output bounding and details
The extension SHALL cap total legacy output at 51,200 characters (`50 * 1024`) by slicing and appending `\n... (output truncated, <total> chars total — refine the query or lower the result limit)` with `outputTruncated: true`; return zero results as `No results found. Try a different search term or broader query.` with `success: true` and `count: 0`; and include `count`, `truncatedCount`, `snippetChars`, `outputChars`, and `outputTruncated` in details without duplicating full output.

#### Scenario: Aggregate output character ceiling
- **WHEN** 20 large results with `snippetChars: 4000` would exceed 51,200 characters
- **THEN** output is at most 51,200 characters, contains `output truncated` and `refine the query or lower the result limit`, and `outputTruncated` is true

#### Scenario: Zero-result response stays bounded and does not echo a huge query
- **WHEN** a whitespace-padded oversized query matches nothing
- **THEN** the result has `count: 0`, output is at most 51,200 characters, and the output does not contain the full query

#### Scenario: Details omit duplicated output
- **WHEN** a legacy search returns results
- **THEN** `outputChars` equals the returned text length and `details.output` is absent

### Requirement: Anchor Markdown request structure
The extension SHALL parse anchor requests from Markdown lines of optional scalar fields `from`, `to`, `cwd`, and `limit`, and list sections `all`, `any`, and `exclude` followed by `- <term>` lines; it SHALL reject unknown fields, duplicate fields, inline list values, list items outside a section, empty list items, and invalid lines with diagnostics, and SHALL reject requests lacking at least one of `from`/`to`, `cwd`, `all`, or `any`.

#### Scenario: Invalid request structure returns diagnostics
- **WHEN** the request is empty, uses `since`, repeats `from`, has an empty term, or supplies only `limit: 10`
- **THEN** the result has `success: false` with the corresponding markdown, invalid field, duplicate field, empty/malformed request, or missing-constraint message

#### Scenario: List section format enforced
- **WHEN** a list section has an inline value or a list item appears outside a section
- **THEN** parsing fails with the list-section diagnostic

### Requirement: Anchor request limits and time windows
The extension SHALL default anchor `limit` to 50 and cap it at 100, requiring a positive integer; it SHALL accept date-only `YYYY-MM-DD` values or ISO timestamps for `from` and `to`, treating date-only `from` as the start of day and `to` as the end of day in local time; and it SHALL reject invalid dates, invalid limits, empty `cwd`, and a `from` time later than `to`.

#### Scenario: Minimal time window caps limit
- **WHEN** 210 timestamped lines are split between May 14 and May 15 and the request is `from: 2026-05-15`, `to: 2026-05-15`, `limit: 200`
- **THEN** the result is successful with 100 ranges, first range starting at line 1 with reason `time window`

#### Scenario: Date window boundaries are inclusive and validated
- **WHEN** `from` is after `to`, or a date is invalid, or `limit: 0` is used
- **THEN** parsing fails with the invalid time window, invalid date, or invalid limit message

#### Scenario: Empty cwd rejected
- **WHEN** `cwd:` is present with no path value
- **THEN** parsing fails with `Invalid cwd. Provide a non-empty path.`

### Requirement: Anchor sessions directory
The extension SHALL default anchor search to `<agent root>/sessions`, where the agent root is `PI_CODING_AGENT_DIR` if set or `~/.pi/agent`, or to an explicitly supplied sessions directory, and SHALL NOT honor `PI_CODING_AGENT_SESSION_DIR` for anchor search.

#### Scenario: Default anchor directory
- **WHEN** anchor mode is registered without an explicit sessions directory
- **THEN** it scans `<agent root>/sessions` regardless of `PI_CODING_AGENT_SESSION_DIR`

### Requirement: Anchor filesystem scanning and scan caps
The extension SHALL require an existing sessions directory, recursively discover `.jsonl` files in sorted path order, apply default caps of 5000 files and 500000 non-blank lines unless overridden, and fail the whole request with a `Request too broad` diagnostic when a cap is exceeded; it SHALL fail the whole request with `Invalid JSON in <path>:<line>` when any scanned JSONL line is not valid JSON.

#### Scenario: File and line caps fail with diagnostics
- **WHEN** two files exist and `maxFiles: 1`
- **THEN** the result fails and mentions `2 session files exceed`
- **WHEN** `maxLines: 1` on a file with multiple matching-capable lines
- **THEN** the result fails with a scan-cap message

#### Scenario: Invalid JSON line fails with path and line
- **WHEN** the second line of a session file is invalid JSON
- **THEN** the result has `success: false` and the message includes `<path>:2`

### Requirement: Anchor line filtering and matching
The extension SHALL scan JSONL events, carry forward session id and cwd, apply exact `cwd` and inclusive `from`/`to` timestamp constraints, require a valid timestamp when no text constraint exists, match terms as case-insensitive substrings with every `all` term and at least one `any` term required, exclude metadata keys (`type`, `id`, `parentId`, `sessionId`, `session_id`, `timestamp`, `cwd`, `role`, `customType`), and search configured custom user types only via projected user text.

#### Scenario: cwd-only request uses cwd filter and timestamp requirement
- **WHEN** two lines have one cwd matching `/work/project` and one matching `/other/project`
- **THEN** only the matching-cwd line is returned with reason `cwd`

#### Scenario: Metadata is not searched as text
- **WHEN** the request searches for `/work/project` and that string appears only in event metadata `cwd`
- **THEN** no ranges are returned

#### Scenario: all and any match case-insensitively
- **WHEN** `all` contains `alpha beta` or `any` contains `gamma`/`delta`
- **THEN** matching ranges carry reasons `matched all: alpha beta` or `matched any: gamma`

#### Scenario: Custom user message projection
- **WHEN** a `custom_message` custom type is configured as a user input type and contains text plus private metadata/image content
- **THEN** its projected text is searchable and private metadata and image payloads are not returned as matches

#### Scenario: Session id carried from session header
- **WHEN** a session header line declares an id and a later message line has no session id
- **THEN** the returned range carries the header's session id

### Requirement: Anchor term scoring
The extension SHALL score each matching line as two points per matched `all` term plus one point per matched `any` term.

#### Scenario: Matched terms score
- **WHEN** a line matches one `all` term and two `any` terms
- **THEN** its score is 4

### Requirement: Anchor range reasons
For requests without text constraints the extension SHALL label each range `cwd+time window` when both cwd and time constraints are present, `time window` when only a time constraint is present, and `cwd` otherwise; for text-constrained requests it SHALL emit `matched all: <all terms joined by ", ">` when `all` terms are present, `matched any: <matched any terms joined by ", ">` when any `any` terms matched, and join both parts with `; `.

#### Scenario: Time-only and cwd-only reasons
- **WHEN** the request has only `from`/`to`
- **THEN** ranges have reason `time window`
- **WHEN** the request has only `cwd`
- **THEN** ranges have reason `cwd`

#### Scenario: Combined cwd and time reason
- **WHEN** the request has both `cwd` and `from`/`to`
- **THEN** ranges have reason `cwd+time window`

#### Scenario: Combined all and any reason
- **WHEN** a line matches every `all` term and some `any` terms
- **THEN** its reason is `matched all: <terms>; matched any: <matched terms>`

### Requirement: Anchor range merging and exclusion
The extension SHALL merge consecutive line hits in the same file with the same reason into one range spanning the first through last line, with start and end times from the first and last timestamped hits, and SHALL remove ranges whose combined text contains any `exclude` term case-insensitively.

#### Scenario: Contiguous timestamped hits merge
- **WHEN** two adjacent lines fall inside the requested time window
- **THEN** they form one range from the first through the second line with `startTime` and `endTime` from those lines

#### Scenario: Exclude removes matching ranges
- **WHEN** one candidate range contains an excluded term and another does not
- **THEN** only the range without the excluded term is returned

### Requirement: Anchor range sorting and output
The extension SHALL sort text-constrained ranges by score descending, then start time, path, and start line, and non-text ranges by start time, path, and start line; apply the requested limit; return `No matching session anchors found.` when empty; and have the tool output `count: <N>`, an optional `message:` line, and an `anchors:` section with `- <path>:<startLine>-<endLine> — <reason>` lines where reasons are single-line and capped at 180 characters.

#### Scenario: Single-line hits keep start equal to end
- **WHEN** one line matches in a nested project file
- **THEN** the returned range has `startLine` equal to `endLine`

#### Scenario: Anchor tool output
- **WHEN** anchor search succeeds with one range
- **THEN** content text starts with `count: 1`, contains `anchors:` and `<path>:1-1 — matched any: needle`, and does not emit JSON field names
- **AND** details include `success`, `count`, `output`, and `ranges`

#### Scenario: No matches message
- **WHEN** no ranges remain after filtering
- **THEN** the result message is `No matching session anchors found.` and the tool output has `count: 0` and a `message:` line

### Requirement: Partial history coverage
Legacy session_search SHALL expose incomplete coverage alongside its normal result while discovery or indexing is pending, paused or incomplete due to errors. It SHALL preserve existing validation messages and remove the notice after a successful drain.

#### Scenario: Empty index under construction
- **WHEN** no messages are indexed yet during discovery
- **THEN** the empty-index error also carries an incomplete coverage indicator

#### Scenario: Search during and after import
- **WHEN** a match exists before the last eligible file commits
- **THEN** the early result indicates partial coverage and a repeat after completion does not
