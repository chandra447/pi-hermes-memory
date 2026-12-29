## ADDED Requirements

### Requirement: Atomic failure consolidation is confined to the requested scope
Under the existing write lock, direct failure consolidation SHALL match only unchanged, presented sources in the requested scope, including global. This takes precedence over matching all scoped copies. A missing, changed or out-of-scope source SHALL reject the entire scope's plan without disclosing other scopes. Content scanning, duplicate, delimiter, capacity and strict shrink checks still apply.

#### Scenario: Identical copies in three scopes
- **WHEN** global, A and B have identical lessons and B alone is shortened
- **THEN** only B has the condensed text and the global and A copies are unchanged

#### Scenario: A late removal crosses scope
- **WHEN** a plan for A includes a valid merge followed by removal of a global lesson
- **THEN** a scope error rejects the entire plan, the file bytes do not change and both scopes retain their original search results

#### Scenario: A source changes during inference
- **WHEN** another writer changes the entry but leaves the matching substring intact
- **THEN** the stale plan cannot overwrite the new entry or unrelated edits

### Requirement: Condensed failures inherit source metadata
Each condensed failure addition SHALL inherit its matched sources' scope and earliest creation date. An addition without a source SHALL fail the plan. A recognized leading category SHALL be kept instead of prefixing another category. Otherwise normal category formatting applies. The optional failure reason remains supported.

#### Scenario: Single source with a copied category
- **WHEN** a dated correction is shortened and its content already starts with `[correction]` but the category field is absent
- **THEN** the result has exactly one correction prefix and retains its original creation date

#### Scenario: Independent merges and pruning
- **WHEN** a plan merges two failures newest first, shortens a third and finally prunes an older unrelated failure
- **THEN** the first addition has the older date of the pair, the second keeps the third failure's date and neither inherits the pruned entry's date

#### Scenario: A non-category label starts the content
- **WHEN** condensed text begins with an unrelated bracketed label and supplies a category and failure reason
- **THEN** the result retains the label and reason and receives the supplied category prefix
