# memory-search Specification

## Purpose
The `memory_search` tool searches the extended memory store with keyword or natural-language queries, scoped filters, ranked results, usage-hit tracking, and a shared collapsed/expanded result renderer used by search tools.

## Requirements

### Requirement: Tool registration and parameter schema
The extension SHALL register a tool named `memory_search` with label `Memory Search`, a required string `query`, optional `project` string, optional `target` enum of `memory`, `user`, `failure`, or `project`, optional `category` enum of `failure`, `correction`, `insight`, `preference`, `convention`, or `tool-quirk`, optional numeric `limit`, and a custom result renderer.

#### Scenario: Schema exposes all supported filters
- **WHEN** the `memory_search` tool is registered
- **THEN** its name is `memory_search` and its parameter schema exposes `query`, `project`, `target`, `category`, and `limit`
- **AND** `target` accepts `memory`, `user`, `failure`, and `project`

#### Scenario: Renderer is registered
- **WHEN** the extension registers its tools
- **THEN** `memory_search` has a render function attached for collapsed and expanded display

### Requirement: Query validation
The extension SHALL reject an absent or whitespace-only query with `success: false` and message `query is required`, and SHALL reject a search when the extended memory store contains zero entries with `success: false` and message `No memories in extended store yet. Use memory_add to store memories.`

#### Scenario: Blank query
- **WHEN** `memory_search` is called with an empty or whitespace-only query
- **THEN** the result has `success: false` and text `query is required`

#### Scenario: Empty extended store
- **WHEN** `memory_search` is called with a non-empty query while the store has no entries
- **THEN** the result has `success: false` and text `No memories in extended store yet. Use memory_add to store memories.`

### Requirement: Result limit bounds
The extension SHALL default the result limit to 10 when `limit` is omitted or zero and SHALL cap positive limits at 20.

#### Scenario: Default limit
- **WHEN** `memory_search` is called without `limit`
- **THEN** at most 10 entries are returned

#### Scenario: Limit capped at twenty
- **WHEN** `memory_search` is called with `limit` greater than 20
- **THEN** at most 20 entries are returned

### Requirement: Project filtering
The tool schema SHALL declare `project` as an optional string; at the search layer an omitted `project` SHALL apply no restriction, a string `project` SHALL require an exact project match, and a `null` project SHALL match global-only entries.

#### Scenario: Project filter combines with target project
- **WHEN** `target: "project"` is combined with an explicit `project` name
- **THEN** only memory entries for that named project are returned
- **AND** combining `target: "project"` with a null project at the search layer matches no entries

#### Scenario: Project filter narrows entries
- **WHEN** `project` is supplied with a project name
- **THEN** only entries attributed to that project are returned

### Requirement: Target and category filtering
The extension SHALL map `target: "memory"` to all memory-target entries regardless of project, `target: "user"` and `target: "failure"` to that exact target, and `target: "project"` to memory-target entries with a non-null project; it SHALL apply `category` as an exact match.

#### Scenario: Target memory includes global and project entries
- **WHEN** memories exist globally and under a project and `memory_search` is called with `target: "memory"`
- **THEN** both global and project-attributed memory entries can be returned

#### Scenario: Target project excludes global memories
- **WHEN** a global entry and a project-attributed memory entry match the query and `target: "project"` is used
- **THEN** only project-attributed memory entries are returned

#### Scenario: Category filter
- **WHEN** `category` is supplied
- **THEN** only entries with that exact category are returned

### Requirement: Ranking and result fields
The extension SHALL order full-text matches by relevance score ascending (BM25 best match first), breaking ties by `last_referenced` date descending, and SHALL return each entry with its mutation target, project scope, category, content, created date, and last-referenced date.

#### Scenario: Dense older match outranks fresher diluted match
- **WHEN** an older entry matches both query terms densely and a newer long entry mentions one term once
- **THEN** the dense older entry is returned first

### Requirement: Result output format
The extension SHALL format a successful non-empty search as a header `Found <N> memories matching "<query>":` followed by one line per entry containing an emoji, `scope=<scope>`, `[target=<target>]`, an optional ` [<category>]`, and the entry content; scope SHALL be `global` or `project:<URL-encoded project>`, target SHALL be `project` for memory entries with a non-null project and otherwise the stored target, and emoji SHALL be `👤` for user, `⚠️` for failure, and `🧠` otherwise.

#### Scenario: Labels cover all scopes and targets
- **WHEN** global memory, global user, global failure, project memory, and project failure entries match
- **THEN** the output contains `scope=global [target=memory]`, `scope=global [target=user]`, `scope=global [target=failure]`, `scope=project:project-a [target=project]`, and `scope=project:project-a [target=failure]`

#### Scenario: Project names with brackets are encoded reversibly
- **WHEN** a project is named `foo] bar`
- **THEN** its scope label is `scope=project:foo%5D%20bar`
- **AND** the emitted result line still normalizes back to the original entry text

### Requirement: Entry date line
The extension SHALL follow each formatted memory entry line with `   Created: <created> | Last used: <lastReferenced>`.

#### Scenario: Entry includes dates
- **WHEN** a memory search returns an entry with created and last-referenced dates
- **THEN** the output includes a line `   Created: <created> | Last used: <lastReferenced>`

### Requirement: No-match response
The extension SHALL return `success: true`, `count: 0`, and message `No memories found matching "<query>". Try a different search term or broader query.` when a valid search returns no entries.

#### Scenario: No matching entries
- **WHEN** the query matches no stored entry
- **THEN** the result has `success: true`, `count: 0`, and the no-memories-found message

### Requirement: Usage-hit tracking
The extension SHALL record one usage hit for every entry returned by a successful non-empty search by incrementing `hit_count` and updating `last_hit_at` in a single batched update, unless usage tracking is disabled; tracking failures SHALL be caught, reported with a warning, and MUST NOT change the successful search result; zero-result searches SHALL record no hits.

#### Scenario: Every returned entry counts
- **WHEN** two searches return one entry and two entries respectively
- **THEN** the shared entry's hit count increases by two and the other entry's hit count increases by one

#### Scenario: No results record nothing
- **WHEN** a search returns no entries
- **THEN** no usage signals are written

#### Scenario: Tracking can be disabled
- **WHEN** the tool is registered with usage tracking disabled
- **THEN** returned entries are not updated

#### Scenario: Tracking failure is fail-open
- **WHEN** recording usage hits throws after results were found
- **THEN** the result still has `success: true` and contains the matching entries

### Requirement: Explicit full-text operator handling
The extension SHALL detect uppercase operator words `OR`, `AND`, `NOT`, and `NEAR` and pass explicit operator queries through as query syntax, except unquoted barewords carrying a hyphen and composed of a letter/digit/mark-led value plus letters, digits, marks, underscores, dots, and hyphens SHALL be double-quoted; quoted text SHALL be copied verbatim, and column filters, `NEAR(...)` groups, prefix `*` queries, and leading-hyphen terms SHALL remain untouched.

#### Scenario: Operator query preserved
- **WHEN** the query is `auth OR database`
- **THEN** it is used as operator query syntax without term quoting

#### Scenario: Hyphenated bareword quoted in operator query
- **WHEN** the query is `alpha OR policy-only`
- **THEN** the effective query is `alpha OR "policy-only"`

#### Scenario: Deliberate syntax untouched
- **WHEN** the query is `content:"alpha policy-only mode" OR beta`, `NEAR(policy-only alpha, 5)`, `policy-only* OR alpha`, or `alpha OR -policy-only`
- **THEN** the text is preserved byte-for-byte

#### Scenario: Column-filtered quoted phrase with hyphen stays valid
- **WHEN** the query is `content:"alpha policy-only mode" OR beta`
- **THEN** the search succeeds and returns entries matching either side

### Requirement: Natural-language query normalization
The extension SHALL tokenize non-operator natural-language queries into quoted phrases and bare terms, preserve quoted phrases whole, drop unquoted connector words `and`, `or`, `not`, `near` case-insensitively, drop high-frequency English stop words case-insensitively while retaining intent-bearing words such as `can`, `need`, `off`, `like`, and `get`, and join the remaining terms as double-quoted terms with internal quotes doubled and separated by spaces for implicit-AND matching.

#### Scenario: Stop words are dropped
- **WHEN** the query is `how to fix the authentication bug`
- **THEN** only meaningful terms such as `authentication` and `bug` are searched

#### Scenario: All-stop-word query normalizes to empty
- **WHEN** the query is `the a is was were` or `for in on`
- **THEN** normalization yields no searchable FTS terms

#### Scenario: Quoted phrases keep stop words
- **WHEN** the query is `"the quick brown fox" jumps`
- **THEN** the phrase `"the quick brown fox"` and term `jumps` are both searched

#### Scenario: Intent-bearing words retained
- **WHEN** the query is `can need off like get`
- **THEN** all five terms are searched

### Requirement: Full-text search and operator recovery
The extension SHALL return exact implicit-AND full-text matches when any exist; an all-stop-word/connector query SHALL fall back to a scoped literal substring search over raw non-connector terms; a valid explicit-operator query that matches nothing SHALL NOT be broadened; and a malformed explicit-operator query SHALL be retried as natural-language terms and then as a natural-language OR query.

#### Scenario: All-stop-word query reaches literal fallback
- **WHEN** the query is `the and or` and an entry contains `the`
- **THEN** results include the entry containing `the`

#### Scenario: Explicit operator query with no matches is not broadened
- **WHEN** the query is `pnpm AND nonexistent` or `权限 AND nonexistent`
- **THEN** no results are returned

#### Scenario: Malformed operator words recover as natural language
- **WHEN** the query is `DO NOT USE FIND /` and an entry contains `find /`
- **THEN** the entry is returned and no error is thrown

#### Scenario: Malformed operator syntax with no recoverable terms returns empty
- **WHEN** the query is `AND OR NOT`
- **THEN** the search returns an empty array without throwing

#### Scenario: Unmatched quotes do not throw
- **WHEN** the query is `issue "timeout`
- **THEN** the search returns an array without throwing

#### Scenario: Blank query returns empty
- **WHEN** the query is whitespace only
- **THEN** no entries are returned

### Requirement: Natural-language broadening and final literal fallback
The extension SHALL retry a missed multi-term natural-language query as an OR query and then, if still empty, as a scoped literal substring search over its normalized non-stop-word terms; a single-term natural-language query that misses full-text search SHALL return no results.

#### Scenario: Multi-term strict miss broadens through OR
- **WHEN** the query is `name identity Naruto` and an entry is `user's name is Naruto`
- **THEN** the entry is returned

#### Scenario: Multi-term natural-language query ends in literal fallback
- **WHEN** the query is `权限 漏洞` and entries contain `权限检查` and `漏洞修复`
- **THEN** both entries are returned through the literal fallback

#### Scenario: Stop words are excluded from the final literal fallback
- **WHEN** the query is `is ps db` and one entry contains `psdb` while another contains `this is fine`
- **THEN** the `psdb` entry is returned and the `this is fine` entry is not

### Requirement: CJK substring search behavior
The extension SHALL make pure CJK substrings of three or more characters and normal English tokens match through full-text search, SHALL fall back to a scoped literal substring search for one- or two-character CJK queries, and SHALL apply project, target, category, and limit filters on every fallback path.

#### Scenario: Three-character-plus CJK substring matches
- **WHEN** the stored entry contains `设备清单包含 NAS 和备份策略` and the query is `设备清单`
- **THEN** the entry is returned

#### Scenario: English token in CJK text matches
- **WHEN** the stored entry contains `设备清单包含 NAS 和备份策略` and the query is `NAS`
- **THEN** the entry is returned

#### Scenario: Two-character CJK query uses literal fallback
- **WHEN** the query is `设备` or `项目`
- **THEN** matching entries are returned with requested target/project filters applied

#### Scenario: Multi-term short CJK fallback honors filters and limit
- **WHEN** the query is `权限 漏洞` with `project`, `target`, or `limit` options
- **THEN** the returned entries satisfy those filters and the limit

### Requirement: Literal fallback escaping and bounds
The extension SHALL escape backslash, percent, and underscore characters in literal substring patterns with an explicit escape character, SHALL trim and drop empty literal terms, SHALL cap the literal fallback OR chain at 32 terms and each term at 256 characters, and SHALL order literal fallback results by `last_referenced` descending with the requested limit.

#### Scenario: Percent wildcard is literal
- **WHEN** the query is `%` and one entry contains `100%` while another does not
- **THEN** only entries containing `%` are returned

#### Scenario: Whitespace-only quoted phrase is dropped
- **WHEN** the query is `"   " ps db`
- **THEN** results do not include every entry in the store

#### Scenario: Oversized term lists and terms do not throw
- **WHEN** the query contains 1200 terms or a single term longer than 50 KB
- **THEN** the literal fallback does not throw

### Requirement: Full-text query error classification
The extension SHALL treat an error as a recoverable query error only when it is an Error whose message contains `fts5` or `unterminated string`; errors containing `malformed` or `sql logic error` and non-Error values SHALL NOT be classified as query errors.

#### Scenario: FTS query errors are recognized
- **WHEN** an Error message contains `fts5: syntax error` or `unterminated string`
- **THEN** it is classified as a recoverable query error

#### Scenario: Corruption signals are not swallowed
- **WHEN** an Error message is `database disk image is malformed` or `SQL logic error` or `file is not a database`
- **THEN** it is not classified as a recoverable query error

#### Scenario: Unrelated values are not query errors
- **WHEN** the value is `disk full` or a non-Error string
- **THEN** it is not classified as a recoverable query error

### Requirement: Shared search result view normalization
The extension SHALL normalize a tool result into a display view with status `failure` when the result marks an error or `details.success` is false, `success` when rendered text is non-empty, and `empty` otherwise; the collapsed summary SHALL use the first non-empty line for non-failures and error/message/reason details or the first non-empty line or `Error` for failures, with fallback summary `No output` when no text exists.

#### Scenario: Error result becomes failure
- **WHEN** a tool result has `details.success: false` and message `query is required`
- **THEN** the normalized status is `failure` and the collapsed line includes `query is required`

#### Scenario: Empty result becomes empty
- **WHEN** a tool result has no text content and no failure marker
- **THEN** the normalized status is `empty`

### Requirement: Shared search result layout
The extension SHALL collapse tool results to a single width-fitted summary line, appending an expand hint when more text is hidden, prepend `In progress: ` to partial summaries unless the summary already contains progress wording, preserve the head and tail of failure or warning summaries when width permits, and expand to the full sanitized text when expanded.

#### Scenario: Collapsed and expanded views differ
- **WHEN** a result contains multiple lines
- **THEN** the collapsed view is one line containing the first line and an expand hint, and the expanded view equals the full result text

#### Scenario: Partial summary prefix
- **WHEN** a partial result summary does not already mention progress
- **THEN** the rendered summary begins with `In progress: `
- **WHEN** the summary already contains progress wording such as `处理中`
- **THEN** no duplicate prefix is added

### Requirement: Shared search result sanitization
The extension SHALL sanitize ANSI escapes and control, surrogate, and interlinear-annotation characters (U+FFF9–U+FFFB), except newline and tab, from the rendered copy only; leave the original tool result unmutated; and fit CJK and ANSI rows to the requested width without clearing the outer background.

#### Scenario: Hostile text is sanitized only for display
- **WHEN** a result contains ANSI escapes, OSC/DCS/ST sequences, carriage returns, NUL, backspace, or DEL
- **THEN** rendered output contains none of those characters while the original result object stays unchanged
- **AND** interlinear-annotation characters U+FFF9–U+FFFB are removed

#### Scenario: CJK and ANSI rows fit the requested width
- **WHEN** a partial or expanded result contains CJK text and ANSI styling
- **THEN** every rendered row has visible width equal to the available width and preserves the outer tool-card background

### Requirement: Shared search result theming
The extension SHALL choose the card background as pending when partial, error when the host marks the result as an error, else success; and choose the foreground as warning when partial, error on failure status, muted when empty, else tool output.

#### Scenario: Theme and status mapping
- **WHEN** rendering partial, host-error, successful, or logical-failure results
- **THEN** the card background is pending for partial, error for host-marked errors, and success otherwise, including logical failures with a success card background
- **AND** the foreground is warning when partial, error on failure status, muted when empty, and tool output for success

### Requirement: Search tool summary formatting
The extension SHALL summarize search and session-search results whose details contain a numeric `count` as `Found 1 result` for one result or `Found <N> results` otherwise, without changing the expanded text.

#### Scenario: Count summary
- **WHEN** a search result has `count: 3`
- **THEN** its collapsed summary is `Found 3 results` and its expanded text is the original tool text
