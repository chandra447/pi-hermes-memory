import { createHash } from 'node:crypto';
import { DatabaseManager } from './db.ts';
import {
  buildFallbackFts5Query,
  buildNaturalLanguageFallbackQuery,
  collectLikeTerms,
  collectNaturalLanguageTerms,
  isFts5QueryError,
  normalizeFts5Query,
  normalizeNaturalLanguageFts5Query,
} from './fts-query.ts';
import { normalizeMemoryLookupText } from './memory-lookup.ts';
import { MDSYNC_METADATA_KEY_PREFIX } from '../constants.ts';
import type { MemoryCategory } from '../types.ts';

export { isFts5QueryError };

const MEMORY_SELECT_COLUMNS = `
  id,
  project,
  target,
  category,
  content,
  failure_reason,
  tool_state,
  corrected_to,
  created,
  last_referenced
`;

// The BM25-ranked search joins memory_fts, which also has a `content` column,
// so that one query needs the same list qualified with the `memories` alias.
const MEMORY_SELECT_COLUMNS_M = MEMORY_SELECT_COLUMNS
  .split(',')
  .map((column) => `m.${column.trim()}`)
  .join(',\n        ');

const FAILURE_CATEGORY_SET = new Set<MemoryCategory>([
  'failure',
  'correction',
  'insight',
  'preference',
  'convention',
  'tool-quirk',
]);

/**
 * A memory entry stored in SQLite.
 */
export interface SqliteMemoryEntry {
  id: number;
  project: string | null;
  target: 'memory' | 'user' | 'failure';
  category: MemoryCategory | null;
  content: string;
  failureReason: string | null;
  toolState: string | null;
  correctedTo: string | null;
  created: string;
  lastReferenced: string;
}

export interface SqliteMemorySyncInput {
  content: string;
  target: 'memory' | 'user' | 'failure';
  project?: string | null;
  category?: MemoryCategory | null;
  failureReason?: string | null;
  toolState?: string | null;
  correctedTo?: string | null;
  created?: string | null;
  lastReferenced?: string | null;
}

export interface SqliteMemorySyncResult {
  action: 'inserted' | 'existing';
  entry: SqliteMemoryEntry;
}

export interface SqliteMemoryUpdateResult {
  matched: number;
  updated: number;
  entries: SqliteMemoryEntry[];
}

export interface SqliteMemoryRemoveResult {
  matched: number;
  removed: number;
}

export interface SqliteMemoryRemoveOptions {
  target: 'memory' | 'user' | 'failure';
  project?: string | null;
}

export interface MarkdownMemoryReconcileResult {
  inserted: number;
  existing: number;
  removed: number;
  /**
   * True when the scope was left un-reconciled because of a genuine FTS5
   * search-index error. Markdown remains the source of truth and the write
   * did not fail; search may be stale until /memory-sync-markdown rebuilds
   * the index. Callers should surface that repair guidance to the user.
   */
  degraded?: boolean;
  /** Human-readable reason for the degraded state, when degraded is true. */
  degradedReason?: string;
}

export interface MarkdownReconcileOptions {
  /** Repair path. Ignore stored fingerprint and rewrite the scope. */
  force?: boolean;
}

interface MarkdownScopeSyncState {
  sha256: string;
  entryCount: number;
}

function markdownScopeSyncKey(target: string, project: string | null): string {
  return MDSYNC_METADATA_KEY_PREFIX + JSON.stringify([target, project]);
}

function parseMarkdownScopeSyncState(value: unknown): MarkdownScopeSyncState | null {
  if (typeof value !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (Object.keys(rec).length !== 2) return null;
  const { sha256, entryCount } = rec;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) return null;
  if (typeof entryCount !== 'number' || !Number.isInteger(entryCount) || entryCount < 0) return null;
  return { sha256, entryCount };
}

export interface ParsedMarkdownMemoryEntry extends SqliteMemorySyncInput {}

function today(): string {
  return new Date().toISOString().split('T')[0];
}

function normalizeNullable(value?: string | null): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeCategory(value?: MemoryCategory | null): MemoryCategory | null {
  return value ?? null;
}

function mapRow(row: {
  id: number;
  project: string | null;
  target: string;
  category: string | null;
  content: string;
  failure_reason: string | null;
  tool_state: string | null;
  corrected_to: string | null;
  created: string;
  last_referenced: string;
}): SqliteMemoryEntry {
  return {
    id: row.id,
    project: row.project,
    target: row.target as 'memory' | 'user' | 'failure',
    category: row.category as MemoryCategory | null,
    content: row.content,
    failureReason: row.failure_reason,
    toolState: row.tool_state,
    correctedTo: row.corrected_to,
    created: row.created,
    lastReferenced: row.last_referenced,
  };
}

function buildScopeConditions(params: unknown[], target?: string, project?: string | null, category?: MemoryCategory | null): string[] {
  const conditions: string[] = [];

  if (target) {
    conditions.push('target = ?');
    params.push(target);
  }

  if (project !== undefined) {
    if (project === null) {
      conditions.push('project IS NULL');
    } else {
      conditions.push('project = ?');
      params.push(project);
    }
  }

  if (category !== undefined) {
    if (category === null) {
      conditions.push('category IS NULL');
    } else {
      conditions.push('category = ?');
      params.push(category);
    }
  }

  return conditions;
}

/** Maps memory_search target filters onto SQLite columns (search paths only). */
function buildSearchTargetConditions(params: unknown[], target: string | undefined, tablePrefix: string): string[] {
  const conditions: string[] = [];

  if (target === 'project') {
    conditions.push(`${tablePrefix}.target = 'memory'`);
    conditions.push(`${tablePrefix}.project IS NOT NULL`);
  } else if (target) {
    conditions.push(`${tablePrefix}.target = ?`);
    params.push(target);
  }

  return conditions;
}

function getMemoryById(dbManager: DatabaseManager, id: number): SqliteMemoryEntry | null {
  const db = dbManager.getDb();
  const row = db.prepare(`
    SELECT ${MEMORY_SELECT_COLUMNS}
    FROM memories
    WHERE id = ?
  `).get(id) as {
    id: number;
    project: string | null;
    target: string;
    category: string | null;
    content: string;
    failure_reason: string | null;
    tool_state: string | null;
    corrected_to: string | null;
    created: string;
    last_referenced: string;
  } | undefined;

  return row ? mapRow(row) : null;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function minDate(a: string, b: string): string {
  const aValid = isValidIsoDate(a);
  const bValid = isValidIsoDate(b);
  if (aValid && bValid) return a <= b ? a : b;
  if (bValid) return b;
  if (aValid) return a;
  return today();
}

function maxDate(a: string, b: string): string {
  const aValid = isValidIsoDate(a);
  const bValid = isValidIsoDate(b);
  if (aValid && bValid) return a >= b ? a : b;
  if (bValid) return b;
  if (aValid) return a;
  return today();
}

function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, '\\$&');
}

// The literal fallback builds one OR'd LIKE per term, so its shape is bounded:
// a whitespace-only phrase trims to an empty pattern that matches every row, an
// OR chain past SQLite's expression depth limit throws, and a pattern over
// SQLITE_MAX_LIKE_PATTERN_LENGTH (50 KB) makes the LIKE itself fail.
const LITERAL_FALLBACK_MAX_TERMS = 32;
const LITERAL_FALLBACK_MAX_TERM_CHARS = 256;

function isShortCjkLiteralQuery(query: string): boolean {
  const trimmed = query.trim();
  return [...trimmed].length <= 2
    && /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(trimmed);
}

function parseMetadataComment(raw: string): { text: string; created: string; lastReferenced: string; project: string | null } {
  const match = raw.match(/^(.*?)\s*<!--\s*created=([^,\r\n<>]+),\s*last=([^,\r\n<>]+)(?:,\s*project64=([A-Za-z0-9_-]+))?\s*-->\s*$/s);
  if (match) {
    let project: string | null = null;
    if (match[4]) {
      try { project = Buffer.from(match[4], 'base64url').toString('utf-8').trim() || null; } catch {}
    }
    return {
      text: match[1].trim(),
      created: match[2].trim(),
      lastReferenced: match[3].trim(),
      project,
    };
  }

  const fallback = today();
  return {
    text: raw.trim(),
    created: fallback,
    lastReferenced: fallback,
    project: null,
  };
}

/**
 * Add a memory entry to the SQLite store.
 */
export function addMemory(
  dbManager: DatabaseManager,
  content: string,
  target: 'memory' | 'user' | 'failure' = 'memory',
  project: string | null = null,
  category: MemoryCategory | null = null,
  failureReason: string | null = null,
  toolState: string | null = null,
  correctedTo: string | null = null,
  created = today(),
  lastReferenced = created
): SqliteMemoryEntry {
  const db = dbManager.getDb();

  const result = db.prepare(`
    INSERT INTO memories (project, target, category, content, failure_reason, tool_state, corrected_to, created, last_referenced)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(project, target, category, content, failureReason, toolState, correctedTo, created, lastReferenced);

  return {
    id: Number(result.lastInsertRowid),
    project,
    target,
    category,
    content,
    failureReason,
    toolState,
    correctedTo,
    created,
    lastReferenced,
  };
}

/**
 * Build the visible failure-memory text stored in Markdown.
 */
export function formatFailureMemoryContent(
  content: string,
  options: {
    category: MemoryCategory;
    failureReason?: string | null;
    toolState?: string | null;
    correctedTo?: string | null;
    project?: string | null;
  }
): string {
  const categoryTag = `[${options.category}]`;
  const parts = [`${categoryTag} ${content.trim()}`.trim()];
  if (options.failureReason) parts.push(`Failed: ${options.failureReason}`);
  if (options.toolState) parts.push(`Tool state: ${options.toolState}`);
  if (options.correctedTo) parts.push(`Corrected to: ${options.correctedTo}`);
  return parts.join(' — ');
}

/**
 * Parse a Markdown memory entry into SQLite sync fields.
 * Best-effort only: if failure metadata cannot be fully reconstructed,
 * content is still imported and available for search.
 */
export function parseMarkdownMemoryEntry(
  rawEntry: string,
  target: 'memory' | 'user' | 'failure',
  project: string | null = null,
): ParsedMarkdownMemoryEntry {
  const metadata = parseMetadataComment(rawEntry);
  const { text, created, lastReferenced } = metadata;
  const parsedProject = normalizeNullable(project);

  if (target !== 'failure') {
    return {
      content: text,
      target,
      project: parsedProject,
      created,
      lastReferenced,
    };
  }

  let category: MemoryCategory | null = null;
  let failureReason: string | null = null;
  let toolState: string | null = null;
  let correctedTo: string | null = null;

  const categoryMatch = text.match(/^\[([^\]]+)\]\s+/);
  if (categoryMatch && FAILURE_CATEGORY_SET.has(categoryMatch[1] as MemoryCategory)) {
    category = categoryMatch[1] as MemoryCategory;
  }

  const segments = text.split(' — ');
  for (const segment of segments.slice(1)) {
    if (segment.startsWith('Failed: ') && !failureReason) {
      failureReason = segment.slice('Failed: '.length).trim() || null;
      continue;
    }
    if (segment.startsWith('Tool state: ') && !toolState) {
      toolState = segment.slice('Tool state: '.length).trim() || null;
      continue;
    }
    if (segment.startsWith('Corrected to: ') && !correctedTo) {
      correctedTo = segment.slice('Corrected to: '.length).trim() || null;
    }
  }

  return {
    content: text,
    target: 'failure',
    project: parsedProject,
    category,
    failureReason,
    toolState,
    correctedTo,
    created,
    lastReferenced,
  };
}

/**
 * Idempotently sync a Markdown-backed memory entry into SQLite.
 * Duplicate identity is exact: project + target + category + content.
 */
export function syncMemoryEntry(
  dbManager: DatabaseManager,
  input: SqliteMemorySyncInput,
): SqliteMemorySyncResult {
  const db = dbManager.getDb();
  const content = input.content.trim();
  const project = normalizeNullable(input.project);
  const category = normalizeCategory(input.category);
  const failureReason = normalizeNullable(input.failureReason);
  const toolState = normalizeNullable(input.toolState);
  const correctedTo = normalizeNullable(input.correctedTo);
  const created = input.created?.trim() || today();
  const lastReferenced = input.lastReferenced?.trim() || created;

  const params: unknown[] = [];
  const conditions = buildScopeConditions(params, input.target, project, category);
  conditions.push('content = ?');
  params.push(content);

  const existing = db.prepare(`
    SELECT ${MEMORY_SELECT_COLUMNS}
    FROM memories
    WHERE ${conditions.join(' AND ')}
    ORDER BY id ASC
    LIMIT 1
  `).get(...params) as {
    id: number;
    project: string | null;
    target: string;
    category: string | null;
    content: string;
    failure_reason: string | null;
    tool_state: string | null;
    corrected_to: string | null;
    created: string;
    last_referenced: string;
  } | undefined;

  if (!existing) {
    const insertCreated = isValidIsoDate(created) ? created : today();
    const insertLastReferenced = isValidIsoDate(lastReferenced) ? lastReferenced : insertCreated;
    return {
      action: 'inserted',
      entry: addMemory(
        dbManager,
        content,
        input.target,
        project,
        category,
        failureReason,
        toolState,
        correctedTo,
        insertCreated,
        insertLastReferenced,
      ),
    };
  }

  const updatedCreated = minDate(existing.created, created);
  const updatedLastReferenced = maxDate(existing.last_referenced, lastReferenced);
  const updatedCategory = (existing.category as MemoryCategory | null) ?? category;
  const updatedFailureReason = existing.failure_reason ?? failureReason;
  const updatedToolState = existing.tool_state ?? toolState;
  const updatedCorrectedTo = existing.corrected_to ?? correctedTo;

  db.prepare(`
    UPDATE memories
    SET category = ?, failure_reason = ?, tool_state = ?, corrected_to = ?, created = ?, last_referenced = ?
    WHERE id = ?
  `).run(
    updatedCategory,
    updatedFailureReason,
    updatedToolState,
    updatedCorrectedTo,
    updatedCreated,
    updatedLastReferenced,
    existing.id,
  );

  return {
    action: 'existing',
    entry: getMemoryById(dbManager, existing.id)!,
  };
}

/**
 * Make one exact Markdown target/project scope authoritative in SQLite.
 * Upserts and orphan deletion are committed together when transactions are
 * supported by the active SQLite driver.
 */
export function reconcileMarkdownMemoryScope(
  dbManager: DatabaseManager,
  rawEntries: string[],
  target: 'memory' | 'user' | 'failure',
  project: string | null = null,
  options?: MarkdownReconcileOptions,
): MarkdownMemoryReconcileResult {
  const normalizedProject = normalizeNullable(project);
  const syncKey = markdownScopeSyncKey(target, normalizedProject);
  const hash = createHash('sha256').update(JSON.stringify(rawEntries)).digest('hex');
  const force = options?.force === true;

  // The full reconcile runs against the CURRENT database handle. It must fetch
  // it via dbManager.getDb() rather than a pre-fetched handle: after corruption
  // recovery quarantines the old file and rebuilds a fresh one, the retry has
  // to run on the new handle.
  const reconcile = (): MarkdownMemoryReconcileResult => {
    const db = dbManager.getDb();

    // Read the fingerprint row on the force path too: an emptying scope needs it
    // to know whether a stale row is worth deleting, and force is the repair
    // command, where one indexed read costs nothing.
    const stateRow = db.prepare(
      'SELECT value FROM extension_metadata WHERE key = ?',
    ).get(syncKey) as { value: string } | undefined;
    const state = parseMarkdownScopeSyncState(stateRow?.value);
    if (!force && state && state.sha256 === hash) {
      // Liveness here is a row COUNT over this scope's slice: the fingerprint
      // binds markdown bytes, not the mirror's content, so a mirror that drifted
      // without changing its row count keeps skipping. That is the deliberate
      // trade for the per-startup sweep this gate removes; the forced
      // /memory-sync-markdown reconcile is the repair for every such drift,
      // including a search index that lost rows.
      const countParams: unknown[] = [];
      const countConditions = buildScopeConditions(countParams, target, normalizedProject);
      const countRow = db.prepare(
        `SELECT COUNT(*) as count FROM memories WHERE ${countConditions.join(' AND ')}`,
      ).get(...countParams) as { count: number } | undefined;
      const count = Number(countRow?.count ?? 0);
      if (count === state.entryCount) {
        return { inserted: 0, existing: state.entryCount, removed: 0 };
      }
    }

    let inserted = 0;
    let existing = 0;
    let removed = 0;
    const desiredIdentities = new Set<string>();

    for (const rawEntry of rawEntries) {
      const parsed = parseMarkdownMemoryEntry(rawEntry, target, normalizedProject);
      desiredIdentities.add(JSON.stringify([
        normalizeCategory(parsed.category),
        parsed.content.trim(),
      ]));
      const result = syncMemoryEntry(dbManager, parsed);
      if (result.action === 'inserted') inserted++;
      else existing++;
    }

    const params: unknown[] = [];
    const conditions = buildScopeConditions(params, target, normalizedProject);
    const scopedRows = db.prepare(`
      SELECT id, content, category
      FROM memories
      WHERE ${conditions.join(' AND ')}
      ORDER BY id ASC
    `).all(...params) as Array<{ id: number; content: string; category: MemoryCategory | null }>;
    const retainedIdentities = new Set<string>();
    const orphanIds: number[] = [];
    for (const row of scopedRows) {
      const identity = JSON.stringify([normalizeCategory(row.category), row.content.trim()]);
      if (!desiredIdentities.has(identity) || retainedIdentities.has(identity)) {
        orphanIds.push(row.id);
      } else {
        retainedIdentities.add(identity);
      }
    }

    if (orphanIds.length > 0) {
      const placeholders = orphanIds.map(() => '?').join(', ');
      removed = db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...orphanIds).changes;
    }

    const unique = desiredIdentities.size;
    if (unique === 0) {
      // Only a scope that previously had a fingerprint needs the delete; an
      // always-empty scope costs two reads, never a write transaction.
      if (state) {
        db.prepare('DELETE FROM extension_metadata WHERE key = ?').run(syncKey);
      }
    } else {
      db.prepare(
        'INSERT OR REPLACE INTO extension_metadata (key, value) VALUES (?, ?)',
      ).run(syncKey, JSON.stringify({ sha256: hash, entryCount: unique }));
    }

    return { inserted, existing, removed };
  };

  const run = (): MarkdownMemoryReconcileResult => {
    const db = dbManager.getDb();
    const transactional = db.transaction?.(reconcile);
    return transactional ? transactional() : reconcile();
  };

  try {
    // Corruption errors (e.g. "database disk image is malformed") are NOT
    // search-index problems: they must stay on the recovery path so
    // DatabaseManager quarantines the corrupt file, rebuilds a fresh one, and
    // retries this sync (#186). Swallowing them would hide corruption and
    // leave a corrupt database in place.
    return dbManager.withCorruptionRecovery(run);
  } catch (err) {
    if (isFts5QueryError(err)) {
      // A genuine FTS5 query/index error means the search index is stale or
      // broken, not that the database is corrupt. Markdown is the source of
      // truth, so the write must not fail: warn in the log and report a
      // DEGRADED result so the caller can surface the /memory-sync-markdown
      // repair guidance to the user.
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(`[pi-hermes-memory] FTS5 search index error during markdown sync (search may be stale; run /memory-sync-markdown): ${detail}`);
      return { inserted: 0, existing: 0, removed: 0, degraded: true, degradedReason: detail };
    }
    throw err;
  }
}

function failureProject(rawEntry: string): string | null {
  return parseMetadataComment(rawEntry).project;
}

export function reconcileMarkdownFailureScopes(
  dbManager: DatabaseManager,
  rawEntries: string[],
  options?: MarkdownReconcileOptions,
): MarkdownMemoryReconcileResult {
  const entriesByProject = new Map<string | null, string[]>();
  for (const rawEntry of rawEntries) {
    const project = failureProject(rawEntry);
    const entries = entriesByProject.get(project) ?? [];
    entries.push(rawEntry);
    entriesByProject.set(project, entries);
  }

  const mirroredProjects = dbManager.getDb().prepare(`
    SELECT DISTINCT project
    FROM memories
    WHERE target = 'failure'
  `).all() as Array<{ project: string | null }>;
  const projects = new Set<string | null>([
    null,
    ...entriesByProject.keys(),
    ...mirroredProjects.map(({ project }) => normalizeNullable(project)),
  ]);
  const total: MarkdownMemoryReconcileResult = { inserted: 0, existing: 0, removed: 0 };

  for (const project of projects) {
    const result = reconcileMarkdownMemoryScope(
      dbManager,
      entriesByProject.get(project) ?? [],
      'failure',
      project,
      options,
    );
    total.inserted += result.inserted;
    total.existing += result.existing;
    total.removed += result.removed;
    if (result.degraded && !total.degraded) {
      // Surface the first degraded scope: repair guidance applies to the whole
      // sync run, and the first reason is the one to act on.
      total.degraded = true;
      total.degradedReason = result.degradedReason;
    }
  }

  return total;
}

/**
 * Best-effort substring replacement for SQLite-backed memory sync.
 * Updates all matches in the scoped slice to recover from prior duplicate rows.
 */
export function replaceSyncedMemories(
  dbManager: DatabaseManager,
  oldText: string,
  updates: {
    content: string;
    target: 'memory' | 'user' | 'failure';
    project?: string | null;
    category?: MemoryCategory | null;
    failureReason?: string | null;
    toolState?: string | null;
    correctedTo?: string | null;
    lastReferenced?: string | null;
  },
): SqliteMemoryUpdateResult {
  const db = dbManager.getDb();
  const normalizedOldText = normalizeMemoryLookupText(oldText);
  if (!normalizedOldText) return { matched: 0, updated: 0, entries: [] };
  const params: unknown[] = [];
  const conditions = buildScopeConditions(params, updates.target, updates.project);
  conditions.push(`content LIKE ? ESCAPE '\\'`);
  params.push(`%${escapeLikePattern(normalizedOldText)}%`);

  const rows = db.prepare(`
    SELECT ${MEMORY_SELECT_COLUMNS}
    FROM memories
    WHERE ${conditions.join(' AND ')}
    ORDER BY id ASC
  `).all(...params) as Array<{
    id: number;
    project: string | null;
    target: string;
    category: string | null;
    content: string;
    failure_reason: string | null;
    tool_state: string | null;
    corrected_to: string | null;
    created: string;
    last_referenced: string;
  }>;

  if (rows.length === 0) {
    return { matched: 0, updated: 0, entries: [] };
  }

  const nextLastReferenced = updates.lastReferenced?.trim() || today();

  for (const row of rows) {
    db.prepare(`
      UPDATE memories
      SET content = ?,
          category = ?,
          failure_reason = ?,
          tool_state = ?,
          corrected_to = ?,
          last_referenced = ?
      WHERE id = ?
    `).run(
      updates.content.trim(),
      updates.category === undefined ? row.category : updates.category,
      updates.failureReason === undefined ? row.failure_reason : normalizeNullable(updates.failureReason),
      updates.toolState === undefined ? row.tool_state : normalizeNullable(updates.toolState),
      updates.correctedTo === undefined ? row.corrected_to : normalizeNullable(updates.correctedTo),
      nextLastReferenced,
      row.id,
    );
  }

  return {
    matched: rows.length,
    updated: rows.length,
    entries: rows
      .map((row) => getMemoryById(dbManager, row.id))
      .filter((entry): entry is SqliteMemoryEntry => entry !== null),
  };
}

/**
 * Best-effort substring removal for SQLite-backed memory sync.
 * Deletes all matches in the scoped slice to recover from prior duplicate rows.
 */
export function removeSyncedMemories(
  dbManager: DatabaseManager,
  oldText: string,
  options: SqliteMemoryRemoveOptions,
): SqliteMemoryRemoveResult {
  const db = dbManager.getDb();
  const normalizedOldText = normalizeMemoryLookupText(oldText);
  if (!normalizedOldText) return { matched: 0, removed: 0 };
  const params: unknown[] = [];
  const conditions = buildScopeConditions(params, options.target, options.project);
  conditions.push(`content LIKE ? ESCAPE '\\'`);
  params.push(`%${escapeLikePattern(normalizedOldText)}%`);

  const matchingIds = db.prepare(`
    SELECT id
    FROM memories
    WHERE ${conditions.join(' AND ')}
  `).all(...params) as Array<{ id: number }>;

  if (matchingIds.length === 0) {
    return { matched: 0, removed: 0 };
  }

  const deleteParams = matchingIds.map((row) => row.id);
  const placeholders = deleteParams.map(() => '?').join(', ');
  const result = db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...deleteParams);

  return {
    matched: matchingIds.length,
    removed: result.changes,
  };
}

/**
 * Exact removal for Markdown entries whose full content is known.
 * Used for FIFO eviction cleanup, where substring matching could remove
 * unrelated SQLite mirror rows that merely contain the evicted text.
 */
export function removeExactSyncedMemories(
  dbManager: DatabaseManager,
  content: string,
  options: SqliteMemoryRemoveOptions,
): SqliteMemoryRemoveResult {
  const db = dbManager.getDb();
  const params: unknown[] = [];
  const conditions = buildScopeConditions(params, options.target, options.project);
  conditions.push('content = ?');
  params.push(content.trim());

  const matchingIds = db.prepare(`
    SELECT id
    FROM memories
    WHERE ${conditions.join(' AND ')}
  `).all(...params) as Array<{ id: number }>;

  if (matchingIds.length === 0) {
    return { matched: 0, removed: 0 };
  }

  const deleteParams = matchingIds.map((row) => row.id);
  const placeholders = deleteParams.map(() => '?').join(', ');
  const result = db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...deleteParams);

  return {
    matched: matchingIds.length,
    removed: result.changes,
  };
}

/**
 * Search memories using FTS5.
 */
export function searchMemories(
  dbManager: DatabaseManager,
  query: string,
  options: { project?: string; target?: string; category?: MemoryCategory; limit?: number } = {}
): SqliteMemoryEntry[] {
  if (query.trim().length === 0) {
    return [];
  }

  const db = dbManager.getDb();
  const { project, target, category, limit = 10 } = options;

  const conditions: string[] = [];
  const params: unknown[] = [];

  // FTS5 match via JOIN with BM25 ranking
  const normalizedQuery = normalizeFts5Query(query);

  let ftsParseError = false;

  const runSearch = (matchQuery: string): SqliteMemoryEntry[] => {
    const conditions: string[] = [];
    const params: unknown[] = [];

    conditions.push('memory_fts MATCH ?');
    params.push(matchQuery);

    if (project !== undefined) {
      if (project === null) {
        conditions.push('m.project IS NULL');
      } else {
        conditions.push('m.project = ?');
        params.push(project);
      }
    }

    conditions.push(...buildSearchTargetConditions(params, target, 'm'));

    if (category) {
      conditions.push('m.category = ?');
      params.push(category);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const sql = `
      SELECT
        ${MEMORY_SELECT_COLUMNS_M},
        bm25(memory_fts) AS rank_score
      FROM memories m
      JOIN memory_fts ON memory_fts.rowid = m.id
      ${whereClause}
      ORDER BY rank_score ASC, m.last_referenced DESC
      LIMIT ?
    `;

    try {
      const rows = db.prepare(sql).all(...params, limit) as Array<{
        id: number;
        project: string | null;
        target: string;
        category: string | null;
        content: string;
        failure_reason: string | null;
        tool_state: string | null;
        corrected_to: string | null;
        created: string;
        last_referenced: string;
        rank_score: number;
      }>;

      return rows.map(mapRow);
    } catch (err) {
      if (isFts5QueryError(err)) {
        ftsParseError = true;
        return [];
      }
      throw err;
    }
  };

  // FTS5's trigram tokenizer cannot match one- and two-character CJK terms.
  // Use a scoped literal fallback only for those terms so FTS operators and
  // normal tokenized searches retain their existing semantics.
  const runShortCjkFallback = (): SqliteMemoryEntry[] => {
    const conditions: string[] = ["m.content LIKE ? ESCAPE '\\'"];
    const params: unknown[] = [`%${escapeLikePattern(query.trim())}%`];

    if (project !== undefined) {
      if (project === null) {
        conditions.push('m.project IS NULL');
      } else {
        conditions.push('m.project = ?');
        params.push(project);
      }
    }
    conditions.push(...buildSearchTargetConditions(params, target, 'm'));

    if (category) {
      conditions.push('m.category = ?');
      params.push(category);
    }

    const rows = db.prepare(`
      SELECT ${MEMORY_SELECT_COLUMNS}
      FROM memories m
      WHERE ${conditions.join(' AND ')}
      ORDER BY m.last_referenced DESC
      LIMIT ?
    `).all(...params, limit) as Array<{
      id: number;
      project: string | null;
      target: string;
      category: string | null;
      content: string;
      failure_reason: string | null;
      tool_state: string | null;
      corrected_to: string | null;
      created: string;
      last_referenced: string;
    }>;
    return rows.map(mapRow);
  };

  // Every term a stop word or connector leaves FTS5 nothing to match.
  const runLiteralLikeFallback = (terms: string[]): SqliteMemoryEntry[] => {
    const literalTerms = terms
      .map((term) => term.trim())
      .filter((term) => term.length > 0)
      .slice(0, LITERAL_FALLBACK_MAX_TERMS)
      .map((term) => term.slice(0, LITERAL_FALLBACK_MAX_TERM_CHARS));
    if (literalTerms.length === 0) return [];

    const conditions: string[] = [
      `(${literalTerms.map(() => "m.content LIKE ? ESCAPE '\\'").join(' OR ')})`,
    ];
    const params: unknown[] = literalTerms.map((term) => `%${escapeLikePattern(term)}%`);

    if (project !== undefined) {
      if (project === null) {
        conditions.push('m.project IS NULL');
      } else {
        conditions.push('m.project = ?');
        params.push(project);
      }
    }
    conditions.push(...buildSearchTargetConditions(params, target, 'm'));
    if (category) {
      conditions.push('m.category = ?');
      params.push(category);
    }

    const rows = db.prepare(`
      SELECT ${MEMORY_SELECT_COLUMNS}
      FROM memories m
      WHERE ${conditions.join(' AND ')}
      ORDER BY m.last_referenced DESC
      LIMIT ?
    `).all(...params, limit) as Array<{
      id: number;
      project: string | null;
      target: string;
      category: string | null;
      content: string;
      failure_reason: string | null;
      tool_state: string | null;
      corrected_to: string | null;
      created: string;
      last_referenced: string;
    }>;
    return rows.map(mapRow);
  };

  if (normalizedQuery.length === 0) {
    // Nothing survived normalization, so the raw terms are the only thing left
    // to search for.
    return runLiteralLikeFallback(collectLikeTerms(query));
  }

  const exactResults = runSearch(normalizedQuery);
  if (exactResults.length > 0) {
    return exactResults;
  }

  if (isShortCjkLiteralQuery(query)) {
    return runShortCjkFallback();
  }

  // A query with uppercase operator words (e.g. "DO NOT USE FIND /") passes
  // through as raw FTS5 syntax; when that fails to parse, retry it as natural
  // language instead of silently returning nothing. Valid operator queries
  // that legitimately match nothing keep their exact semantics.
  if (ftsParseError) {
    const nlQuery = normalizeNaturalLanguageFts5Query(query);
    if (nlQuery.length === 0 || nlQuery === normalizedQuery) {
      return [];
    }
    const nlResults = runSearch(nlQuery);
    if (nlResults.length > 0) {
      return nlResults;
    }
    const nlFallback = buildNaturalLanguageFallbackQuery(query);
    if (nlFallback && nlFallback !== nlQuery) {
      return runSearch(nlFallback);
    }
    return nlResults;
  }

  const fallbackQuery = buildFallbackFts5Query(query);
  if (!fallbackQuery || fallbackQuery === normalizedQuery) {
    return exactResults;
  }

  const broadenedResults = runSearch(fallbackQuery);
  if (broadenedResults.length > 0) {
    return broadenedResults;
  }

  // A natural-language query has no exact semantics to preserve, unlike the
  // operator and single-term queries that return above. When both the
  // implicit-AND search and the OR broadened search miss, degrade to the same
  // scoped literal fallback session search ends with: terms below the trigram
  // window — two-character CJK terms are the common case (#291) — match neither
  // FTS search, and dropping them would report no results for stored text. The
  // terms are the ones the FTS query searched for, so stop words the FTS search
  // dropped cannot match — or count as a hit — here either.
  return runLiteralLikeFallback(collectNaturalLanguageTerms(query));
}

/**
 * Get all memories, optionally filtered.
 */
export function getMemories(
  dbManager: DatabaseManager,
  options: { project?: string | null; target?: string; category?: MemoryCategory } = {}
): SqliteMemoryEntry[] {
  const db = dbManager.getDb();
  const { project, target, category } = options;

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (project !== undefined) {
    if (project === null) {
      conditions.push('project IS NULL');
    } else {
      conditions.push('project = ?');
      params.push(project);
    }
  }

  if (target) {
    conditions.push('target = ?');
    params.push(target);
  }

  if (category) {
    conditions.push('category = ?');
    params.push(category);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const rows = db.prepare(`
    SELECT ${MEMORY_SELECT_COLUMNS}
    FROM memories
    ${whereClause}
    ORDER BY last_referenced DESC
  `).all(...params) as Array<{
    id: number;
    project: string | null;
    target: string;
    category: string | null;
    content: string;
    failure_reason: string | null;
    tool_state: string | null;
    corrected_to: string | null;
    created: string;
    last_referenced: string;
  }>;

  return rows.map(mapRow);
}

/**
 * Remove a memory by ID.
 */
export function removeMemory(dbManager: DatabaseManager, id: number): boolean {
  const db = dbManager.getDb();
  const result = db.prepare('DELETE FROM memories WHERE id = ?').run(id);
  return result.changes > 0;
}

/**
 * Get recent failure memories (last N days).
 */
export function getRecentFailures(
  dbManager: DatabaseManager,
  maxAgeDays = 7,
  project?: string | null
): SqliteMemoryEntry[] {
  const db = dbManager.getDb();
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - maxAgeDays);
  const cutoffStr = cutoff.toISOString().split('T')[0];

  const conditions: string[] = ['target = ?', 'created >= ?'];
  const params: unknown[] = ['failure', cutoffStr];

  if (project !== undefined) {
    if (project === null) {
      conditions.push('project IS NULL');
    } else {
      conditions.push('(project = ? OR project IS NULL)');
      params.push(project);
    }
  }

  const rows = db.prepare(`
    SELECT ${MEMORY_SELECT_COLUMNS}
    FROM memories
    WHERE ${conditions.join(' AND ')}
    ORDER BY created DESC
    LIMIT 5
  `).all(...params) as Array<{
    id: number;
    project: string | null;
    target: string;
    category: string | null;
    content: string;
    failure_reason: string | null;
    tool_state: string | null;
    corrected_to: string | null;
    created: string;
    last_referenced: string;
  }>;

  return rows.map(mapRow);
}

/**
 * Update a memory's last_referenced date.
 */
export function touchMemory(dbManager: DatabaseManager, id: number): void {
  const db = dbManager.getDb();
  db.prepare('UPDATE memories SET last_referenced = ? WHERE id = ?').run(today(), id);
}

/**
 * Per-entry recall stats gathered from the memory_search read path.
 */
export interface MemoryUsageSignal {
  hits: number;
  /** ISO date (YYYY-MM-DD) of the most recent recall, or null if never recalled. */
  lastHit: string | null;
}

/**
 * Record one recall per given entry id (batched, single statement). Called by
 * the memory_search tool after results are returned; failures must never
 * break search, so callers are expected to swallow errors from this function.
 */
export function recordSearchHits(dbManager: DatabaseManager, ids: number[]): void {
  if (ids.length === 0) return;
  const db = dbManager.getDb();
  const placeholders = ids.map(() => '?').join(', ');
  db.prepare(
    `UPDATE memories SET hit_count = hit_count + 1, last_hit_at = ? WHERE id IN (${placeholders})`,
  ).run(today(), ...ids);
}

/**
 * Recall stats for every entry in a store scope, keyed by entry CONTENT only
 * (trimmed — the same stripped form MemoryStore entries and the SQLite mirror
 * both use). Note this is narrower than syncMemoryEntry's identity
 * (project+target+category+content): two rows with identical text but
 * different categories share one signal, and the first matching row wins —
 * harmless for advisory tie-breaker data. Entries with no recorded recalls
 * are absent from the map.
 */
export function getMemoryUsageSignals(
  dbManager: DatabaseManager,
  options: { target: 'memory' | 'user' | 'failure'; project?: string | null }
): Map<string, MemoryUsageSignal> {
  const db = dbManager.getDb();
  const { target, project = null } = options;
  const params: unknown[] = [target];
  const conditions = ['target = ?'];
  if (project === null) {
    conditions.push('project IS NULL');
  } else {
    conditions.push('project = ?');
    params.push(project);
  }

  const rows = db.prepare(`
    SELECT content, hit_count, last_hit_at
    FROM memories
    WHERE ${conditions.join(' AND ')}
  `).all(...params) as Array<{ content: string; hit_count: number | bigint; last_hit_at: string | null }>;

  const signals = new Map<string, MemoryUsageSignal>();
  for (const row of rows) {
    const hits = typeof row.hit_count === 'bigint' ? Number(row.hit_count) : (row.hit_count ?? 0);
    if (hits > 0 && !signals.has(row.content)) {
      signals.set(row.content, { hits, lastHit: row.last_hit_at ?? null });
    }
  }
  return signals;
}

/**
 * Get memory statistics.
 */
export function getMemoryStats(dbManager: DatabaseManager): {
  total: number;
  byProject: { project: string | null; count: number }[];
  byTarget: { target: string; count: number }[];
} {
  const db = dbManager.getDb();

  const total = (db.prepare('SELECT COUNT(*) as count FROM memories').get() as { count: number }).count;

  const byProject = db.prepare(`
    SELECT project, COUNT(*) as count
    FROM memories
    GROUP BY project
    ORDER BY count DESC
  `).all() as { project: string | null; count: number }[];

  const byTarget = db.prepare(`
    SELECT target, COUNT(*) as count
    FROM memories
    GROUP BY target
    ORDER BY count DESC
  `).all() as { target: string; count: number }[];

  return { total, byProject, byTarget };
}
