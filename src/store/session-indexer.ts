import fs from 'node:fs';
import { DEFAULT_MAX_MESSAGE_CONTENT_LENGTH } from '../constants.ts';
import { DatabaseManager, isDatabaseBusyError } from './db.ts';
import type { SqliteDatabase } from './sqlite/index.ts';
import {
  classifySessionFile,
  getSessionFiles,
  messageFromSearchEntry,
  parseMessageEntry,
  type ParsedMessage,
  type ParsedSession,
} from './session-parser.ts';
import { readSessionRecords } from './session-stream.ts';
import { runWithBusyRetry } from './session-index-retry.ts';
import {
  discoverSessionHistory,
  type SessionDiscoveryCandidate,
  type SessionDiscoveryOptions,
  type SessionDiscoveryResult,
} from './session-discovery.ts';
import {
  checkpointIsValid,
  deleteFailureRecord,
  fingerprintFile,
  matchesFailureRecord,
  pruneMissingFailureRecords,
  pruneOrphanCheckpoints,
  readCheckpoint,
  readFailureRecord,
  SESSION_CHECKPOINT_PREFIX,
  statSessionFile,
  writeCheckpoint,
  writeFailureRecord,
  type SessionCheckpoint,
  type SessionCheckpointHeader,
  type SessionFileStat,
} from './session-checkpoint.ts';

export const LAST_SESSION_BACKFILL_KEY = 'last_session_backfill';
export const SESSION_BACKFILL_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const SESSION_INDEX_BUSY_TIMEOUT_MS = 25;
export const SESSION_INDEX_BUSY_RETRY_DELAYS_MS = [50, 150, 400, 800] as const;
export const SESSION_INDEX_BATCH_MESSAGES = 64;
export const SESSION_INDEX_BATCH_MAX_CHARS = 512 * 1024;

/**
 * Index result for a single session.
 */
export interface IndexResult {
  sessionId: string;
  messagesIndexed: number;
  skipped: boolean; // true if the session already existed and no new messages were indexed
}

/**
 * Bulk index result.
 */
export interface BulkIndexResult {
  sessionsProcessed: number;
  sessionsIndexed: number;
  sessionsSkipped: number;
  messagesIndexed: number;
  errors: string[];
  reachedLimit?: boolean;
  /** Session files skipped because their mtime is outside the retention window. */
  expiredSkipped?: number;
  /**
   * JSONL files skipped because their first line is not a `{"type":"session"}`
   * header. Non-session extension artifacts living in the shared sessions
   * directory land here instead of surfacing as parse errors.
   */
  nonSessionSkipped?: number;
}

interface SessionFileMetadata {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface IncrementalIndexOptions {
  projectDir?: string;
  maxFilesToIndex?: number;
  retentionCutoffMs?: number;
  excludeDirs?: string[];
  signal?: AbortSignal;
  fence?: () => void;
}

export type IncrementalIndexAsyncOptions = IncrementalIndexOptions;

export interface SessionIndexAsyncOptions {
  signal?: AbortSignal;
  force?: boolean;
  fence?: () => void;
}

/**
 * Thrown when a session-history owner lost its lease or generation before a
 * publication transaction committed. Callers treat it as a silent stop, never
 * as a parse error or a finished pass.
 */
export class SessionPublicationFenceError extends Error {
  readonly code = 'SESSION_HISTORY_OWNERSHIP_LOST';

  constructor(message = 'Session history ownership was lost before publication') {
    super(message);
    this.name = 'SessionPublicationFenceError';
  }
}

export function isSessionPublicationFenceError(error: unknown): error is SessionPublicationFenceError {
  return error instanceof SessionPublicationFenceError
    || (typeof error === 'object' && error !== null && 'code' in error && error.code === 'SESSION_HISTORY_OWNERSHIP_LOST');
}

function isWithinRetention(mtimeMs: number, retentionCutoffMs: number | undefined): boolean {
  return !retentionCutoffMs || mtimeMs >= retentionCutoffMs;
}

export function truncateMessageContent(
  content: string,
  maxLength = DEFAULT_MAX_MESSAGE_CONTENT_LENGTH,
): string {
  if (content.length <= maxLength) return content;

  const notice = `\n... (truncated, ${content.length} chars total)\n`;
  const retainedLength = Math.max(0, maxLength - notice.length);
  const prefixLength = Math.ceil(retainedLength / 2);
  const suffixLength = Math.floor(retainedLength / 2);
  const suffix = suffixLength > 0 ? content.slice(-suffixLength) : '';
  return `${content.slice(0, prefixLength)}${notice}${suffix}`;
}

/**
 * Index a single session into the database.
 *
 * @returns IndexResult with count of messages indexed
 */
export function indexSession(dbManager: DatabaseManager, session: ParsedSession): IndexResult {
  return dbManager.withCorruptionRecovery(() =>
    withWriteTimeout(dbManager, () => indexSessionOnce(dbManager, session)));
}

/** Capture the file stamp before reading so a concurrent append remains eligible for backfill. */
export function indexSessionFromFile(dbManager: DatabaseManager, filePath: string): IndexResult | null {
  const attempt = createAttempt();
  const outcome = dbManager.withCorruptionRecovery(() =>
    runScanSync(dbManager, filePath, { force: false, recordFailure: false }, attempt));
  return outcome.result;
}

export async function indexSessionFromFileAsync(
  dbManager: DatabaseManager,
  filePath: string,
  options: SessionIndexAsyncOptions = {},
): Promise<IndexResult | null> {
  return serializePerDatabase(dbManager, options.signal, () =>
    withAsyncCorruptionRecovery(dbManager, async () => {
      const attempt = createAttempt();
      const outcome = await runScanAsync(
        dbManager,
        filePath,
        { force: options.force ?? false, recordFailure: false, signal: options.signal, fence: options.fence },
        attempt,
      );
      return outcome.result;
    }));
}

function indexSessionOnce(dbManager: DatabaseManager, session: ParsedSession, metadata?: SessionFileMetadata): IndexResult {
  const db = dbManager.getDb();

  const existingSession = db.prepare('SELECT id FROM sessions WHERE id = ?').get(session.id) as { id: string } | undefined;
  let added = 0;
  let removed = 0;

  const insertSession = db.prepare(`
    INSERT OR IGNORE INTO sessions (id, project, cwd, started_at, ended_at, message_count)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const insertMsg = db.prepare(`
    INSERT OR IGNORE INTO messages (id, session_id, role, content, timestamp, tool_calls, custom_type)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const updateSession = db.prepare(`
    UPDATE sessions
    SET project = ?,
        cwd = ?,
        ended_at = COALESCE(?, ended_at),
        message_count = (SELECT COUNT(*) FROM messages WHERE session_id = ?)
    WHERE id = ?
  `);

  const writeSession = () => {
    insertSession.run(session.id, session.project, session.cwd, session.startedAt, session.endedAt, session.messages.length);

    removed = db.prepare(`
      DELETE FROM messages WHERE session_id = ? AND custom_type IS NOT NULL
        AND custom_type NOT IN (SELECT value FROM json_each(?))
    `).run(session.id, dbManager.sessionProjectionKey).changes;
    for (const msg of session.messages) {
      added += insertMsg.run(
        msg.id, session.id, msg.role, truncateMessageContent(msg.content), msg.timestamp,
        msg.toolCalls ? JSON.stringify(msg.toolCalls) : null, msg.customType ?? null,
      ).changes;
    }

    updateSession.run(session.project, session.cwd, session.endedAt, session.id, session.id);
    if (metadata) upsertSessionFileMetadata(dbManager, metadata.path, session.id, metadata);
  };

  if (db.transaction) db.transaction(writeSession)();
  else writeSession();

  return { sessionId: session.id, messagesIndexed: added, skipped: Boolean(existingSession) && !added && !removed };
}

type SessionManagerSnapshot = {
  getHeader: () => { id: string; timestamp: string; cwd: string } | null;
  getEntries: () => unknown[];
  getSessionFile?: () => string | undefined;
};

export function parseSessionManagerSnapshot(sessionManager: SessionManagerSnapshot, types?: readonly string[]): ParsedSession | null {
  const header = sessionManager.getHeader();
  if (!header?.id || !header.cwd || !header.timestamp) return null;

  const messages = sessionManager.getEntries()
    .map(entry => parseMessageEntry(entry, types))
    .filter((msg): msg is ParsedSession['messages'][number] => msg !== null);

  return {
    id: header.id,
    project: header.cwd.split('/').pop() ?? header.cwd,
    cwd: header.cwd,
    startedAt: header.timestamp,
    endedAt: null,
    messages,
  };
}

export function indexCurrentSession(dbManager: DatabaseManager, sessionManager: SessionManagerSnapshot): IndexResult | null {
  const session = parseSessionManagerSnapshot(sessionManager, dbManager.userMessageCustomTypes);
  if (!session) return null;
  return indexSession(dbManager, session);
}

export async function indexCurrentSessionAsync(
  dbManager: DatabaseManager,
  sessionManager: SessionManagerSnapshot,
  signal?: AbortSignal,
): Promise<IndexResult | null> {
  const session = parseSessionManagerSnapshot(sessionManager, dbManager.userMessageCustomTypes);
  if (!session) return null;
  return runWriteWithBusyRetry(
    () => withWriteTimeout(dbManager, () => indexSessionOnce(dbManager, session)),
    signal,
  );
}

export function indexLiveSession(dbManager: DatabaseManager, sessionManager: SessionManagerSnapshot): IndexResult | null {
  return dbManager.withCorruptionRecovery(() => {
    const sessionFile = sessionManager.getSessionFile?.();
    if (sessionManager.getSessionFile && !sessionFile) return null;
    if (sessionFile && fs.existsSync(sessionFile)) {
      const attempt = createAttempt();
      const outcome = runScanSync(dbManager, sessionFile, { force: false, recordFailure: false }, attempt);
      if (outcome.result) return outcome.result;
      if (!outcome.noSession) return null;
    }
    return indexCurrentSession(dbManager, sessionManager);
  });
}

export async function indexLiveSessionAsync(
  dbManager: DatabaseManager,
  sessionManager: SessionManagerSnapshot,
  options: SessionIndexAsyncOptions = {},
): Promise<IndexResult | null> {
  return serializePerDatabase(dbManager, options.signal, () =>
    withAsyncCorruptionRecovery(dbManager, async () => {
      const sessionFile = sessionManager.getSessionFile?.();
      if (sessionManager.getSessionFile && !sessionFile) return null;
      if (sessionFile && fs.existsSync(sessionFile)) {
        const attempt = createAttempt();
        const outcome = await runScanAsync(
          dbManager,
          sessionFile,
          { force: options.force ?? false, recordFailure: false, signal: options.signal, fence: options.fence },
          attempt,
        );
        if (outcome.result) return outcome.result;
        if (!outcome.noSession) return null;
      }
      return indexCurrentSessionAsync(dbManager, sessionManager, options.signal);
    }));
}

/** Remove rows created by background review subprocesses that ran with `--no-session`. */
export function pruneEphemeralReviewSessions(dbManager: DatabaseManager): number {
  return dbManager.withCorruptionRecovery(() => {
    const db = dbManager.getDb();
    const candidates = db.prepare(`
      SELECT s.id
      FROM sessions s
      WHERE NOT EXISTS (SELECT 1 FROM session_files sf WHERE sf.session_id = s.id)
        AND EXISTS (
          SELECT 1 FROM messages m
          WHERE m.session_id = s.id AND m.role = 'user'
            AND m.content LIKE ?
        )
    `).all('<file name="%pi-hermes-prompt-%prompt.md">%') as Array<{ id: string }>;

    if (candidates.length === 0) return 0;

    const placeholders = candidates.map(() => '?').join(', ');
    const ids = candidates.map(({ id }) => id);
    const remove = () => {
      db.prepare(`DELETE FROM messages WHERE session_id IN (${placeholders})`).run(...ids);
      return db.prepare(`DELETE FROM sessions WHERE id IN (${placeholders})`).run(...ids).changes;
    };

    return db.transaction ? db.transaction(remove)() : remove();
  });
}

function getSessionFileMetadata(filePath: string): SessionFileMetadata {
  const stat = fs.statSync(filePath);
  return { path: filePath, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
}

function getStoredSessionFileMetadata(dbManager: DatabaseManager, filePath: string): { size: number; mtime_ms: number; projection: string } | undefined {
  return dbManager.getDb().prepare('SELECT size, mtime_ms, projection FROM session_files WHERE path = ?').get(filePath) as { size: number; mtime_ms: number; projection: string } | undefined;
}

function storedSessionFileMatches(dbManager: DatabaseManager, metadata: SessionFileMetadata): boolean {
  const row = getStoredSessionFileMetadata(dbManager, metadata.path);
  return Boolean(row && row.size === metadata.size && row.mtime_ms === metadata.mtimeMs && row.projection === dbManager.sessionProjectionKey);
}

export function upsertSessionFileMetadata(
  dbManager: DatabaseManager,
  filePath: string,
  sessionId: string,
  metadata = getSessionFileMetadata(filePath),
  indexedAt = new Date(),
): void {
  const db = dbManager.getDb();
  db.prepare(`
    INSERT INTO session_files (path, session_id, size, mtime_ms, projection, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      session_id = excluded.session_id,
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      projection = excluded.projection,
      indexed_at = excluded.indexed_at
  `).run(metadata.path, sessionId, metadata.size, metadata.mtimeMs, dbManager.sessionProjectionKey, indexedAt.toISOString());
}

function emptyBulkIndexResult(): BulkIndexResult {
  return { sessionsProcessed: 0, sessionsIndexed: 0, sessionsSkipped: 0, messagesIndexed: 0, errors: [] };
}

interface ScanAttempt {
  header: SessionCheckpointHeader | null;
  sessionExisted: boolean;
  sessionChecked: boolean;
  scanFromStart: boolean;
  stageTable: string;
  stageTableCreated: boolean;
  stageHandle?: SqliteDatabase;
  added: number;
  updated: number;
  removed: number;
  committed: boolean;
  finalResult: IndexResult | null;
  finalStatus?: 'published' | 'mutated';
}

interface ScanOutcome {
  result: IndexResult | null;
  noSession: boolean;
}

interface ScanOptions {
  force: boolean;
  recordFailure: boolean;
  signal?: AbortSignal;
  fence?: () => void;
}

let stageTableCounter = 0;

function createAttempt(): ScanAttempt {
  return {
    header: null,
    sessionExisted: false,
    sessionChecked: false,
    scanFromStart: false,
    stageTable: `session_index_stage_${process.pid}_${++stageTableCounter}`,
    stageTableCreated: false,
    added: 0,
    updated: 0,
    removed: 0,
    committed: false,
    finalResult: null,
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  throw error;
}

function withWriteTimeout<T>(dbManager: DatabaseManager, operation: () => T): T {
  return dbManager.withBusyTimeout(SESSION_INDEX_BUSY_TIMEOUT_MS, operation);
}

function ensureStageTable(db: SqliteDatabase, attempt: ScanAttempt): void {
  if (attempt.stageTableCreated && attempt.stageHandle !== db) {
    throw new Error('Indexing database connection changed during scan; retry required.');
  }
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS ${attempt.stageTable} (
      id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      tool_calls TEXT,
      custom_type TEXT,
      PRIMARY KEY (session_id, id)
    )
  `);
  attempt.stageTableCreated = true;
  attempt.stageHandle = db;
}

function stageBatch(
  dbManager: DatabaseManager,
  header: SessionCheckpointHeader,
  messages: ParsedMessage[],
  attempt: ScanAttempt,
): void {
  const db = dbManager.getDb();
  ensureStageTable(db, attempt);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO ${attempt.stageTable}
      (id, session_id, role, content, timestamp, tool_calls, custom_type)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const work = () => {
    for (const msg of messages) {
      insert.run(
        msg.id,
        header.id,
        msg.role,
        truncateMessageContent(msg.content),
        msg.timestamp,
        msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
        msg.customType ?? null,
      );
    }
  };
  if (db.transaction) db.transaction(work)();
  else work();
}

function dropStageTable(dbManager: DatabaseManager, attempt: ScanAttempt): void {
  if (!attempt.stageTableCreated) return;
  const handle = attempt.stageHandle;
  attempt.stageTableCreated = false;
  attempt.stageHandle = undefined;
  try {
    const db = dbManager.getDb();
    if (db === handle) db.exec(`DROP TABLE IF EXISTS temp.${attempt.stageTable}`);
  } catch {
    // Closed/recovered connections drop TEMP tables with the connection.
  }
}

function publishStagedSession(
  dbManager: DatabaseManager,
  filePath: string,
  stat: SessionFileStat,
  lastOffset: number,
  beforeFingerprint: string,
  attempt: ScanAttempt,
  fence?: () => void,
): void {
  const header = attempt.header!;
  const after = mutationDetected(filePath, stat, beforeFingerprint);
  if (!after) {
    attempt.finalStatus = 'mutated';
    return;
  }
  const checkpointFingerprint = fingerprintFile(filePath, lastOffset);
  const published = withWriteTimeout(dbManager, () => {
    const db = dbManager.getDb();
    ensureStageTable(db, attempt);
    const work = () => {
      fence?.();
      let added = 0;
      let updated = 0;
      let removed = 0;

      db.prepare(`
        INSERT OR IGNORE INTO sessions (id, project, cwd, started_at, ended_at, message_count)
        VALUES (?, ?, ?, ?, NULL, 0)
      `).run(header.id, header.project, header.cwd, header.startedAt);

      const rows = db.prepare(`
        SELECT id, role, content, timestamp, tool_calls, custom_type
        FROM ${attempt.stageTable} WHERE session_id = ?
      `).all(header.id) as Array<{
        id: string; role: string; content: string; timestamp: string; tool_calls: string | null; custom_type: string | null;
      }>;
      const findMessage = db.prepare('SELECT session_id FROM messages WHERE id = ?');
      const insertMessage = db.prepare(`
        INSERT INTO messages (id, session_id, role, content, timestamp, tool_calls, custom_type)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const updateMessage = db.prepare(`
        UPDATE messages
        SET role = ?, content = ?, timestamp = ?, tool_calls = ?, custom_type = ?
        WHERE id = ? AND session_id = ? AND (
          role IS NOT ? OR content IS NOT ? OR timestamp IS NOT ? OR tool_calls IS NOT ? OR custom_type IS NOT ?
        )
      `);

      for (const row of rows) {
        const existing = findMessage.get(row.id) as { session_id: string } | undefined;
        if (!existing) {
          insertMessage.run(row.id, header.id, row.role, row.content, row.timestamp, row.tool_calls, row.custom_type);
          added++;
        } else if (existing.session_id === header.id) {
          const changed = updateMessage.run(
            row.role, row.content, row.timestamp, row.tool_calls, row.custom_type,
            row.id, header.id,
            row.role, row.content, row.timestamp, row.tool_calls, row.custom_type,
          ).changes;
          if (changed) updated++;
        }
      }

      if (attempt.scanFromStart && attempt.sessionExisted) {
        removed += db.prepare(`
          DELETE FROM messages WHERE session_id = ?
            AND id NOT IN (SELECT id FROM ${attempt.stageTable} WHERE session_id = ?)
        `).run(header.id, header.id).changes;
      }
      removed += db.prepare(`
        DELETE FROM messages WHERE session_id = ? AND custom_type IS NOT NULL
          AND custom_type NOT IN (SELECT value FROM json_each(?))
      `).run(header.id, dbManager.sessionProjectionKey).changes;

      db.prepare(`
        UPDATE sessions
        SET project = ?, cwd = ?, ended_at = COALESCE(ended_at, ?),
            message_count = (SELECT COUNT(*) FROM messages WHERE session_id = sessions.id)
        WHERE id = ?
      `).run(header.project, header.cwd, null, header.id);

      const checkpoint: SessionCheckpoint = {
        version: 1,
        offset: lastOffset,
        size: lastOffset,
        mtimeMs: after.mtimeMs,
        ctimeMs: after.ctimeMs,
        ino: stat.ino,
        dev: stat.dev,
        projection: dbManager.sessionProjectionKey,
        fingerprint: checkpointFingerprint,
        header,
      };
      writeCheckpoint(dbManager, filePath, checkpoint);
      upsertSessionFileMetadata(dbManager, filePath, header.id, {
        path: filePath,
        size: lastOffset,
        mtimeMs: Math.trunc(stat.mtimeMs),
      });
      deleteFailureRecord(dbManager, filePath);

      return {
        added,
        updated,
        removed,
        finalResult: {
          sessionId: header.id,
          messagesIndexed: added,
          skipped: attempt.sessionExisted && added === 0 && updated === 0 && removed === 0,
        },
      };
    };
    return db.transaction ? db.transaction(work)() : work();
  });
  attempt.added = published.added;
  attempt.updated = published.updated;
  attempt.removed = published.removed;
  attempt.finalResult = published.finalResult;
  attempt.committed = true;
  attempt.finalStatus = 'published';
}

function discardMutatedSession(
  dbManager: DatabaseManager,
  filePath: string,
  sessionId: string,
  fence?: () => void,
): void {
  withWriteTimeout(dbManager, () => {
    const db = dbManager.getDb();
    const work = () => {
      fence?.();
      db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
      db.prepare('UPDATE sessions SET message_count = 0 WHERE id = ?').run(sessionId);
      db.prepare('DELETE FROM extension_metadata WHERE key = ?').run(`${SESSION_CHECKPOINT_PREFIX}${filePath}`);
      db.prepare('DELETE FROM session_files WHERE path = ?').run(filePath);
    };
    if (db.transaction) db.transaction(work)();
    else work();
  });
}

function mutationDetected(
  filePath: string,
  stat: SessionFileStat,
  beforeFingerprint: string,
): SessionFileStat | null {
  const after = statSessionFile(filePath);
  if (after.ino !== stat.ino || after.dev !== stat.dev) return null;
  if (after.size < stat.size) return null;
  if (after.size === stat.size
    && (after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)) return null;
  if (fingerprintFile(filePath, stat.size) !== beforeFingerprint) return null;
  return after;
}

function* scanFileSteps(
  dbManager: DatabaseManager,
  filePath: string,
  options: ScanOptions,
  attempt: ScanAttempt,
): Generator<(() => void) | undefined, ScanOutcome> {
  throwIfAborted(options.signal);
  options.fence?.();
  const stat = statSessionFile(filePath);
  const stored = options.force ? undefined : readCheckpoint(dbManager, filePath);
  const checkpoint = checkpointIsValid(dbManager, filePath, stored, stat) ? stored : undefined;
  let offset = checkpoint?.offset ?? 0;
  attempt.header = checkpoint?.header ?? null;
  attempt.sessionExisted = Boolean(checkpoint);
  attempt.sessionChecked = Boolean(checkpoint);
  const scanFromStart = offset === 0;
  attempt.scanFromStart = scanFromStart;
  const beforeFingerprint = fingerprintFile(filePath, stat.size);
  const batch: ParsedMessage[] = [];
  let batchChars = 0;
  let lastOffset = offset;
  const pending: ParsedMessage[] = [];
  let pendingChars = 0;
  let overflowBeforeHeader = false;

  const flush = (): (() => void) | undefined => {
    if (!attempt.header || batch.length === 0) return undefined;
    const header = attempt.header;
    const messages = batch.splice(0, batch.length);
    batchChars = 0;
    return () => stageBatch(dbManager, header, messages, attempt);
  };

  try {
  let startOffset = offset;
  for (;;) {
    let restart = false;
    for (const record of readSessionRecords(filePath, startOffset, stat.size, options.signal, dbManager.userMessageCustomTypes)) {
      if (!record) {
        yield undefined;
        continue;
      }
      if (record.offset >= 0) lastOffset = record.offset;
      const entry = record.entry;
      if (!entry) continue;
      if (entry.type === 'session' && entry.id && entry.cwd && entry.timestamp) {
        if (!attempt.header) {
          const header: SessionCheckpointHeader = {
            id: entry.id,
            project: entry.cwd.split('/').pop() ?? entry.cwd,
            cwd: entry.cwd,
            startedAt: entry.timestamp,
          };
          attempt.header = header;
          const row = dbManager.getDb().prepare('SELECT id FROM sessions WHERE id = ?').get(header.id);
          attempt.sessionExisted = Boolean(row);
          attempt.sessionChecked = true;
          if (overflowBeforeHeader) {
            overflowBeforeHeader = false;
            pending.length = 0;
            pendingChars = 0;
            batch.length = 0;
            batchChars = 0;
            lastOffset = 0;
            startOffset = 0;
            restart = true;
            break;
          }
          for (const message of pending) {
            batch.push(message);
            batchChars += message.content.length;
          }
          pending.length = 0;
          pendingChars = 0;
        }
        continue;
      }
      const message = messageFromSearchEntry(entry, dbManager.userMessageCustomTypes);
      if (!message) continue;
      if (!attempt.header) {
        if (!overflowBeforeHeader) {
          pending.push(message);
          pendingChars += message.content.length;
          if (pending.length >= SESSION_INDEX_BATCH_MESSAGES || pendingChars >= SESSION_INDEX_BATCH_MAX_CHARS) {
            overflowBeforeHeader = true;
            pending.length = 0;
            pendingChars = 0;
          }
        }
        continue;
      }
      batch.push(message);
      batchChars += message.content.length;
      if (batch.length >= SESSION_INDEX_BATCH_MESSAGES || batchChars >= SESSION_INDEX_BATCH_MAX_CHARS) {
        const step = flush();
        if (step) yield step;
        yield undefined;
      }
    }
    if (!restart) break;
  }

  const step = flush();
  if (step) yield step;

  throwIfAborted(options.signal);
  if (!attempt.header) {
    if (!mutationDetected(filePath, stat, beforeFingerprint)) {
      return { result: null, noSession: false };
    }
    if (options.recordFailure) {
      yield () => {
        withWriteTimeout(dbManager, () => {
          options.fence?.();
          writeFailureRecord(dbManager, filePath, { size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) });
        });
      };
    }
    return { result: null, noSession: true };
  }

  attempt.finalStatus = undefined;
  yield () => publishStagedSession(dbManager, filePath, stat, lastOffset, beforeFingerprint, attempt, options.fence);
  if (attempt.finalStatus === 'mutated') {
    const sessionId = attempt.header.id;
    yield () => {
      discardMutatedSession(dbManager, filePath, sessionId, options.fence);
      attempt.committed = true;
    };
    return { result: null, noSession: false };
  }
  return { result: attempt.finalResult, noSession: false };
  } finally {
    dropStageTable(dbManager, attempt);
  }
}

function runScanSync(
  dbManager: DatabaseManager,
  filePath: string,
  options: ScanOptions,
  attempt: ScanAttempt,
): ScanOutcome {
  const steps = scanFileSteps(dbManager, filePath, options, attempt);
  try {
    let step = steps.next();
    while (!step.done) {
      if (step.value) step.value();
      step = steps.next();
    }
    return step.value;
  } catch (error) {
    throw error;
  } finally {
    steps.return({ result: null, noSession: false });
  }
}

export async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => { setImmediate(resolve); });
}

function runWriteWithBusyRetry<T>(operation: () => T, signal: AbortSignal | undefined): Promise<T> {
  return runWithBusyRetry(operation, SESSION_INDEX_BUSY_RETRY_DELAYS_MS, signal);
}

async function runScanAsync(
  dbManager: DatabaseManager,
  filePath: string,
  options: ScanOptions,
  attempt: ScanAttempt,
): Promise<ScanOutcome> {
  const steps = scanFileSteps(dbManager, filePath, options, attempt);
  try {
    let step = steps.next();
    while (!step.done) {
      throwIfAborted(options.signal);
      if (step.value === undefined) {
        await yieldToEventLoop();
        throwIfAborted(options.signal);
      } else {
        const operation = step.value;
        await runWriteWithBusyRetry(operation, options.signal);
      }
      step = steps.next();
    }
    return step.value;
  } catch (error) {
    throw error;
  } finally {
    steps.return({ result: null, noSession: false });
  }
}

async function withAsyncCorruptionRecovery<T>(dbManager: DatabaseManager, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!DatabaseManager.isCorruptionError(error)) throw error;
    dbManager.recoverFromCorruption(error);
    return operation();
  }
}

const databaseQueues = new Map<string, Promise<void>>();

function serializePerDatabase<T>(
  dbManager: DatabaseManager,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const key = dbManager.getPath();
  const previous = databaseQueues.get(key) ?? Promise.resolve();
  const run = previous.then(async () => {
    throwIfAborted(signal);
    return operation();
  });
  const tail = run.then(() => undefined, () => undefined);
  databaseQueues.set(key, tail);
  return run.finally(() => {
    if (databaseQueues.get(key) === tail) databaseQueues.delete(key);
  });
}

function classifyAndRecordFailure(
  dbManager: DatabaseManager,
  filePath: string,
  classification: 'session' | 'non-session' | 'damaged',
): boolean {
  if (classification === 'non-session') return false;
  if (classification === 'damaged') {
    const failure = readFailureRecord(dbManager, filePath);
    const metadata = getSessionFileMetadata(filePath);
    if (matchesFailureRecord(failure, metadata)) return false;
  }
  return true;
}

function runPerFileScanSync(
  dbManager: DatabaseManager,
  filePath: string,
  classification: 'session' | 'non-session' | 'damaged',
  force: boolean,
): ScanOutcome {
  return dbManager.withCorruptionRecovery(() => {
    const attempt = createAttempt();
    return runScanSync(
      dbManager,
      filePath,
      { force, recordFailure: classification === 'damaged' },
      attempt,
    );
  });
}

function recordOutcome(result: BulkIndexResult, outcome: ScanOutcome, filePath: string): void {
  if (!outcome.result) {
    if (outcome.noSession) result.errors.push(`Failed to parse: ${filePath}`);
    return;
  }
  if (outcome.result.skipped) result.sessionsSkipped++;
  else {
    result.sessionsIndexed++;
    result.messagesIndexed += outcome.result.messagesIndexed;
  }
}

function importSessionFile(dbManager: DatabaseManager, file: string, result: BulkIndexResult): void {
  const kind = classifySessionFile(file);
  if (kind === 'non-session') {
    result.nonSessionSkipped = (result.nonSessionSkipped ?? 0) + 1;
    return;
  }

  result.sessionsProcessed++;
  const outcome = runPerFileScanSync(dbManager, file, kind, true);
  recordOutcome(result, outcome, file);
}

export type SessionCandidateImportStatus =
  | 'indexed'
  | 'skipped'
  | 'error'
  | 'non-session'
  | 'expired'
  | 'ignored-failure';

export interface SessionCandidateImportEvent {
  candidate: SessionDiscoveryCandidate;
  status: SessionCandidateImportStatus;
  /** True when the candidate reached the file scanner. */
  processed: boolean;
  messagesIndexed: number;
  error?: string;
}

export interface SessionCandidateBatchOptions {
  force?: boolean;
  retentionCutoffMs?: number;
  signal?: AbortSignal;
  fence?: () => void;
  onEvent?: (event: SessionCandidateImportEvent) => void;
}

async function scanCandidateWithRecovery(
  dbManager: DatabaseManager,
  filePath: string,
  classification: 'session' | 'damaged',
  options: SessionCandidateBatchOptions,
): Promise<ScanOutcome> {
  let recovered = false;
  for (;;) {
    const attempt = createAttempt();
    try {
      return await runScanAsync(
        dbManager,
        filePath,
        {
          force: options.force ?? false,
          recordFailure: classification === 'damaged',
          signal: options.signal,
          fence: options.fence,
        },
        attempt,
      );
    } catch (error) {
      if (!recovered && DatabaseManager.isCorruptionError(error)) {
        recovered = true;
        dbManager.recoverFromCorruption(error);
        continue;
      }
      throw error;
    }
  }
}

/**
 * Recheck and import one discovered candidate batch under the per-database
 * queue. Events are emitted per candidate so callers keep committed counts
 * when a later file is interrupted.
 */
export async function indexSessionCandidatesAsync(
  dbManager: DatabaseManager,
  candidates: readonly SessionDiscoveryCandidate[],
  options: SessionCandidateBatchOptions = {},
): Promise<void> {
  return serializePerDatabase(dbManager, options.signal, async () => {
    const emit = (event: SessionCandidateImportEvent): void => options.onEvent?.(event);
    for (const candidate of candidates) {
      throwIfAborted(options.signal);
      options.fence?.();

      let classification: 'session' | 'non-session' | 'damaged';
      let metadata: SessionFileMetadata;
      try {
        metadata = getSessionFileMetadata(candidate.path);
        if (options.retentionCutoffMs && !isWithinRetention(metadata.mtimeMs, options.retentionCutoffMs)) {
          emit({ candidate, status: 'expired', processed: false, messagesIndexed: 0 });
          continue;
        }
        if (!options.force && storedSessionFileMatches(dbManager, metadata)) {
          emit({ candidate, status: 'skipped', processed: false, messagesIndexed: 0 });
          continue;
        }
        classification = classifySessionFile(candidate.path);
        if (classification === 'non-session') {
          emit({ candidate, status: 'non-session', processed: false, messagesIndexed: 0 });
          continue;
        }
        if (!options.force && classification === 'damaged') {
          const failure = readFailureRecord(dbManager, candidate.path);
          if (matchesFailureRecord(failure, metadata)) {
            emit({ candidate, status: 'ignored-failure', processed: false, messagesIndexed: 0 });
            continue;
          }
        }
      } catch (error) {
        if (isSessionPublicationFenceError(error)) throw error;
        emit({
          candidate,
          status: 'error',
          processed: true,
          messagesIndexed: 0,
          error: `Error indexing ${candidate.path}: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      try {
        const outcome = await scanCandidateWithRecovery(dbManager, candidate.path, classification, options);
        if (!outcome.result) {
          emit({
            candidate,
            status: 'error',
            processed: true,
            messagesIndexed: 0,
            error: `Failed to parse: ${candidate.path}`,
          });
        } else if (outcome.result.skipped) {
          emit({ candidate, status: 'skipped', processed: true, messagesIndexed: 0 });
        } else {
          emit({
            candidate,
            status: 'indexed',
            processed: true,
            messagesIndexed: outcome.result.messagesIndexed,
          });
        }
      } catch (error) {
        if (
          isSessionPublicationFenceError(error)
          || DatabaseManager.isCorruptionError(error)
          || isDatabaseBusyError(error)
          || options.signal?.aborted
          || (error instanceof Error && error.name === 'AbortError')
        ) {
          throw error;
        }
        emit({
          candidate,
          status: 'error',
          processed: true,
          messagesIndexed: 0,
          error: `Error indexing ${candidate.path}: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      await yieldToEventLoop();
    }
  });
}

export function applySessionCandidateImportEvent(result: BulkIndexResult, event: SessionCandidateImportEvent): void {
  if (event.processed) result.sessionsProcessed++;
  switch (event.status) {
    case 'indexed':
      result.sessionsIndexed++;
      result.messagesIndexed += event.messagesIndexed;
      break;
    case 'skipped':
      result.sessionsSkipped++;
      break;
    case 'expired':
      result.expiredSkipped = (result.expiredSkipped ?? 0) + 1;
      break;
    case 'non-session':
      result.nonSessionSkipped = (result.nonSessionSkipped ?? 0) + 1;
      break;
    case 'error':
      result.errors.push(event.error ?? `Failed to parse: ${event.candidate.path}`);
      break;
    case 'ignored-failure':
      break;
  }
}

function seedSkippedCounts(result: BulkIndexResult, discovery: SessionDiscoveryResult, includeSkipped: boolean): void {
  result.errors.push(...discovery.errors);
  if (includeSkipped) result.sessionsSkipped += discovery.sessionsSkipped;
  if (discovery.nonSessionSkipped > 0) result.nonSessionSkipped = discovery.nonSessionSkipped;
  if (discovery.expiredSkipped > 0) result.expiredSkipped = discovery.expiredSkipped;
}

export function pruneMissingFailurePaths(
  dbManager: DatabaseManager,
  paths: readonly string[],
  fence?: () => void,
): void {
  if (paths.length === 0) return;
  let active = false;
  try {
    const db = dbManager.getDb();
    db.exec('BEGIN IMMEDIATE');
    active = true;
    fence?.();
    for (const filePath of paths) deleteFailureRecord(dbManager, filePath);
    db.exec('COMMIT');
    active = false;
  } catch (error) {
    if (active) {
      try { dbManager.getDb().exec('ROLLBACK'); } catch { /* best effort */ }
    }
    if (isSessionPublicationFenceError(error)) throw error;
    // Best effort cleanup; never fail indexing for a stale failure record.
  }
}

/**
 * Index all sessions from disk. Forces a full streaming parse of every candidate
 * so manual imports repair samples/config changes and corrupted stored files.
 */
export function indexAllSessions(
  dbManager: DatabaseManager,
  sessionsDir: string,
  projectDir?: string,
  retentionCutoffMs = 0,
  excludeDirs: string[] = [],
): BulkIndexResult {
  const files = getSessionFiles(sessionsDir, projectDir, excludeDirs);
  const result = emptyBulkIndexResult();
  let expiredSkipped = 0;

  for (const file of files) {
    if (retentionCutoffMs > 0) {
      try {
        if (!isWithinRetention(getSessionFileMetadata(file).mtimeMs, retentionCutoffMs)) {
          expiredSkipped++;
          continue;
        }
      } catch {
        // Unreadable metadata: let indexing report the real error.
      }
    }
    try {
      importSessionFile(dbManager, file, result);
    } catch (err) {
      result.errors.push(`Error indexing ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (expiredSkipped > 0) result.expiredSkipped = expiredSkipped;
  return result;
}

export async function indexAllSessionsAsync(
  dbManager: DatabaseManager,
  sessionsDir: string,
  projectDir?: string,
  retentionCutoffMs = 0,
  excludeDirs: string[] = [],
  options: SessionIndexAsyncOptions = {},
): Promise<BulkIndexResult> {
  const discovery = await discoverSessionHistory(dbManager, sessionsDir, {
    projectDir,
    excludeDirs,
    retentionCutoffMs,
    mode: 'manual',
    signal: options.signal,
  });
  pruneMissingFailurePaths(dbManager, discovery.missingFailurePaths, options.fence);
  const result = emptyBulkIndexResult();
  seedSkippedCounts(result, discovery, false);
  const batchSize = 50;
  for (let index = 0; index < discovery.candidates.length; index += batchSize) {
    throwIfAborted(options.signal);
    const batch = discovery.candidates.slice(index, index + batchSize);
    await indexSessionCandidatesAsync(dbManager, batch, {
      force: true,
      retentionCutoffMs,
      signal: options.signal,
      fence: options.fence,
      onEvent: (event) => applySessionCandidateImportEvent(result, event),
    });
    await yieldToEventLoop();
  }
  return result;
}

/**
 * Incrementally index session JSONL files without matching stored metadata.
 */
export function indexChangedSessions(
  dbManager: DatabaseManager,
  sessionsDir: string,
  options: IncrementalIndexOptions = {},
): BulkIndexResult {
  return dbManager.withCorruptionRecovery(() => indexChangedSessionsCore(dbManager, sessionsDir, options));
}

function indexChangedSessionsCore(
  dbManager: DatabaseManager,
  sessionsDir: string,
  options: IncrementalIndexOptions,
): BulkIndexResult {
  const files = getSessionFiles(sessionsDir, options.projectDir, options.excludeDirs);
  const maxFilesToIndex = options.maxFilesToIndex ?? 50;
  const result = emptyBulkIndexResult();
  if (!options.projectDir) {
    try { withWriteTimeout(dbManager, () => pruneMissingFailureRecords(dbManager, new Set(files))); } catch { /* best effort */ }
  }
  const changed: Array<SessionFileMetadata & { classification: 'session' | 'damaged' }> = [];

  for (const file of files) {
    try {
      const metadata = getSessionFileMetadata(file);
      if (!isWithinRetention(metadata.mtimeMs, options.retentionCutoffMs)) continue;
      if (storedSessionFileMatches(dbManager, metadata)) {
        result.sessionsSkipped++;
        continue;
      }
      const classification = classifySessionFile(file);
      if (classification === 'non-session') {
        result.nonSessionSkipped = (result.nonSessionSkipped ?? 0) + 1;
        continue;
      }
      if (!classifyAndRecordFailure(dbManager, file, classification)) continue;
      changed.push({ ...metadata, classification });
    } catch (err) {
      result.errors.push(`Error indexing ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  changed.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const metadata of changed) {
    if (result.sessionsProcessed >= maxFilesToIndex) {
      result.reachedLimit = true;
      break;
    }
    try {
      result.sessionsProcessed++;
      const outcome = runPerFileScanSync(dbManager, metadata.path, metadata.classification, false);
      recordOutcome(result, outcome, metadata.path);
    } catch (err) {
      result.errors.push(`Error indexing ${metadata.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

export async function indexChangedSessionsAsync(
  dbManager: DatabaseManager,
  sessionsDir: string,
  options: IncrementalIndexAsyncOptions = {},
): Promise<BulkIndexResult> {
  const maxFilesToIndex = options.maxFilesToIndex ?? 50;
  const discovery = await discoverSessionHistory(dbManager, sessionsDir, {
    projectDir: options.projectDir,
    excludeDirs: options.excludeDirs,
    retentionCutoffMs: options.retentionCutoffMs,
    mode: 'incremental',
    signal: options.signal,
  });
  pruneMissingFailurePaths(dbManager, discovery.missingFailurePaths, options.fence);
  const result = emptyBulkIndexResult();
  seedSkippedCounts(result, discovery, true);
  if (discovery.candidates.length > maxFilesToIndex) result.reachedLimit = true;
  const batch = discovery.candidates.slice(0, maxFilesToIndex);
  if (batch.length > 0) {
    await indexSessionCandidatesAsync(dbManager, batch, {
      force: false,
      retentionCutoffMs: options.retentionCutoffMs,
      signal: options.signal,
      fence: options.fence,
      onEvent: (event) => applySessionCandidateImportEvent(result, event),
    });
  }
  return result;
}

export function countSessionFiles(sessionsDir: string, excludeDirs: string[] = [], sessionOnly = true): number {
  const files = getSessionFiles(sessionsDir, undefined, excludeDirs, false);
  if (!sessionOnly) return files.length;
  let count = 0;
  for (const file of files) {
    if (classifySessionFile(file) !== 'non-session') count++;
  }
  return count;
}

function getLastBackfillTimestamp(dbManager: DatabaseManager): string | null {
  const db = dbManager.getDb();
  const row = db.prepare('SELECT value FROM extension_metadata WHERE key = ?').get(LAST_SESSION_BACKFILL_KEY) as { value: string } | undefined;
  return row?.value ?? null;
}

function isRecentBackfillTimestamp(value: string | null, nowMs: number): boolean {
  if (!value) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed < SESSION_BACKFILL_INTERVAL_MS;
}

export function isBackfillCompletionFresh(dbManager: DatabaseManager, now = new Date()): boolean {
  return isRecentBackfillTimestamp(getLastBackfillTimestamp(dbManager), now.getTime());
}

function sessionFileDemandsWork(dbManager: DatabaseManager, file: string): boolean {
  try {
    const metadata = getSessionFileMetadata(file);
    if (storedSessionFileMatches(dbManager, metadata)) return false;
    const classification = classifySessionFile(file);
    if (classification === 'non-session') return false;
    if (classification === 'damaged') {
      const failure = readFailureRecord(dbManager, file);
      if (matchesFailureRecord(failure, metadata)) return false;
    }
    return true;
  } catch {
    return true;
  }
}

export function needsBackfill(
  dbManager: DatabaseManager,
  sessionsDir: string,
  now = new Date(),
  retentionCutoffMs = 0,
  excludeDirs: string[] = [],
): boolean {
  const files = getSessionFiles(sessionsDir, undefined, excludeDirs, false);
  try { withWriteTimeout(dbManager, () => pruneMissingFailureRecords(dbManager, new Set(files))); } catch { /* best effort */ }

  if (retentionCutoffMs <= 0) {
    for (const file of files) {
      try {
        const metadata = getSessionFileMetadata(file);
        if (storedSessionFileMatches(dbManager, metadata)) continue;
        if (sessionFileDemandsWork(dbManager, file)) return true;
      } catch {
        return true;
      }
    }
    return !isRecentBackfillTimestamp(getLastBackfillTimestamp(dbManager), now.getTime());
  }

  let hasRetainedFile = false;
  for (const file of files) {
    try {
      const metadata = getSessionFileMetadata(file);
      if (!isWithinRetention(metadata.mtimeMs, retentionCutoffMs)) continue;
      hasRetainedFile = true;
      if (!storedSessionFileMatches(dbManager, metadata) && sessionFileDemandsWork(dbManager, file)) {
        return true;
      }
    } catch {
      return true;
    }
  }
  if (!hasRetainedFile) return false;
  return !isRecentBackfillTimestamp(getLastBackfillTimestamp(dbManager), now.getTime());
}

export function touchBackfillTimestamp(dbManager: DatabaseManager, timestamp = new Date()): void {
  const db = dbManager.getDb();
  db.prepare(`
    INSERT INTO extension_metadata (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(LAST_SESSION_BACKFILL_KEY, timestamp.toISOString());
}

export function getSessionStats(dbManager: DatabaseManager): {
  totalSessions: number;
  totalMessages: number;
  projects: { project: string; sessions: number; messages: number }[];
} {
  const db = dbManager.getDb();
  const totals = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM sessions) as sessions,
      (SELECT COUNT(*) FROM messages) as messages
  `).get() as { sessions: number; messages: number };

  const projects = db.prepare(`
    SELECT
      project,
      COUNT(*) as sessions,
      (SELECT COUNT(*) FROM messages m WHERE m.session_id IN (SELECT id FROM sessions s2 WHERE s2.project = s.project)) as messages
    FROM sessions s
    GROUP BY project
    ORDER BY sessions DESC
  `).all() as { project: string; sessions: number; messages: number }[];

  return { totalSessions: totals.sessions, totalMessages: totals.messages, projects };
}

export function retentionCutoffMs(retentionDays: number | undefined): number {
  if (!retentionDays || retentionDays <= 0) return 0;
  return Date.now() - retentionDays * 24 * 60 * 60 * 1000;
}

export function pruneOldSessions(
  dbManager: DatabaseManager,
  retentionDays: number,
): { sessionsRemoved: number; messagesRemoved: number } {
  const db = dbManager.getDb();
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const cutoffIso = new Date(cutoffMs).toISOString();

  const eligibleSessionIds = db.prepare(`
    SELECT s.id
    FROM sessions s
    LEFT JOIN session_files sf ON sf.session_id = s.id
    WHERE
      (sf.path IS NOT NULL AND sf.mtime_ms < ?)
      OR (sf.path IS NULL AND s.started_at < ?)
  `).all(cutoffMs, cutoffIso) as Array<{ id: string }>;

  if (eligibleSessionIds.length === 0) {
    pruneOrphanCheckpoints(dbManager);
    return { sessionsRemoved: 0, messagesRemoved: 0 };
  }

  const messageCount = db.prepare(
    `SELECT COUNT(*) as cnt FROM messages WHERE session_id IN (${eligibleSessionIds.map(() => '?').join(',')})`,
  ).get(...eligibleSessionIds.map((r) => r.id)) as { cnt: number };

  const prune = () => {
    const delMessages = db.prepare(
      `DELETE FROM messages WHERE session_id IN (${eligibleSessionIds.map(() => '?').join(',')})`,
    ).run(...eligibleSessionIds.map((r) => r.id));
    const delSessions = db.prepare(
      `DELETE FROM sessions WHERE id IN (${eligibleSessionIds.map(() => '?').join(',')})`,
    ).run(...eligibleSessionIds.map((r) => r.id));
    pruneOrphanCheckpoints(dbManager);
    return { messagesRemoved: delMessages.changes, sessionsRemoved: delSessions.changes };
  };

  const result = db.transaction ? db.transaction(prune)() : prune();
  return {
    sessionsRemoved: result.sessionsRemoved || eligibleSessionIds.length,
    messagesRemoved: result.messagesRemoved || messageCount.cnt,
  };
}
