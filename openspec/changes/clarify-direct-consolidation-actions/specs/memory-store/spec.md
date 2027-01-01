## ADDED Requirements

### Requirement: Atomic failure consolidation is confined to the requested scope
Under the existing write lock, direct failure consolidation SHALL match only unchanged, presented sources in the requested scope, including global. This takes precedence over matching all scoped copies. A missing, changed or out-of-scope source SHALL reject the entire plan as “source not found in this scope” without searching or disclosing other scopes. Content scanning, duplicate and delimiter checks still apply.

#### Scenario: Identical copies in three scopes
- **WHEN** global, A and B have identical lessons and B alone is shortened
- **THEN** only B has the condensed text and the global and A copies are unchanged

#### Scenario: A late removal crosses scope
- **WHEN** a plan for A includes a valid merge followed by removal of a global lesson
- **THEN** the result is the same as for a missing source, the file bytes do not change and both scopes retain their original search results

#### Scenario: A source changes during inference
- **WHEN** another writer changes the entry but leaves the matching substring intact
- **THEN** the stale plan cannot overwrite the new entry or unrelated edits

### Requirement: Scoped failure consolidation can shrink an over-cap file
Only for direct scoped failure consolidation, a plan SHALL satisfy the size check if and only if it strictly reduces the shared file's encoded character count, even if the result still exceeds the enforced cap. This takes precedence over cap enforcement in Atomic mutation plans for these writes only.

#### Scenario: Several scopes are needed to get under the cap
- **WHEN** a scoped plan shrinks the shared file from 1300 to 1100 characters under a 1000-character cap
- **THEN** the change persists and the next scope can reduce the file further

#### Scenario: No shrink while over the cap
- **WHEN** a scoped plan would leave the file at the same size or increase it
- **THEN** the whole plan is rejected without changing the file

### Requirement: Condensed failures inherit source metadata
Each condensed failure addition SHALL inherit its matched sources' scope and newest creation date. A single source keeps its own date. An addition without a source SHALL fail the plan. A recognized leading category SHALL be kept instead of prefixing another category. Otherwise normal category formatting applies. The optional failure reason remains supported.

#### Scenario: Single source with a copied category
- **WHEN** a dated correction is shortened and its content already starts with `[correction]` but the category field is absent
- **THEN** the result has exactly one correction prefix and retains its original creation date

#### Scenario: Independent merges and pruning
- **WHEN** a plan merges two failures, shortens a third and finally prunes an unrelated failure
- **THEN** the first addition takes the newer date of the pair and the second keeps the third failure's date

#### Scenario: A recent lesson stays eligible for the next prompt
- **WHEN** a two-day-old lesson merges with a ten-day-old lesson under the default seven-day legacy injection window
- **THEN** the merged lesson retains the two-day-old date and remains eligible for injection in the next session

#### Scenario: A non-category label starts the content
- **WHEN** condensed text begins with an unrelated bracketed label and supplies a category and failure reason
- **THEN** the result retains the label and reason and receives the supplied category prefix
