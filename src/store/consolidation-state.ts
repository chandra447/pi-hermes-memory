/**
 * Durable automatic-consolidation checkpoints and sanitized progress.
 *
 * Checkpoints live in SQLite `extension_metadata`, keyed by canonical storage
 * identity hash, tool target and episode opening time. They store only opaque
 * entry digests, revisions, cursors, counters and outcomes — never entry text
 * or provider messages — so a restart can reconcile a pending commit without
 * re-reading prompt data from disk metadata.
 */
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import type { DatabaseManager } from "./db.ts";
import type { MemoryStore } from "./memory-store.ts";
import type { MaintenanceProgress } from "../maintenance.ts";
import { readOverflowEpisodes } from "./overflow-episodes.ts";
import {
  consolidationLockContextFor,
  consolidationLockDbPath,
  consolidationLockStaleMs,
  type ConsolidationMemoryTarget,
  type ConsolidationToolTarget,
} from "./consolidation-lock.ts";

export const CONSOLIDATION_STATE_KEY_PREFIX = "consolidation:v1:";

export type ConsolidationFailureCode =
  | "deadline"
  | "provider"
  | "storage"
  | "cancelled"
  | "invalid"
  | "unknown"
  | "no-progress";

export type ConsolidationOutcomeStatus =
  | "active"
  | "paused"
  | "complete"
  | "no-progress"
  | "failed"
  | "cancelled"
  | "observed";

export interface ConsolidationPendingCommit {
  /** Authoritative file digest reviewed before publication. */
  beforeRevision: string;
  /** Expected authoritative file digest after atomic publication. */
  afterRevision: string;
  nextCursor: number;
  nextBatchChars: number;
  nextFastSuccesses: number;
  /** Opaque digests of the exact presented batch. */
  batchDigests: string[];
  createdAt: number;
}

export interface ConsolidationCheckpoint {
  version: 1;
  identityHash: string;
  target: ConsolidationMemoryTarget;
  toolTarget: ConsolidationToolTarget;
  openAt: number;
  /** Authoritative Markdown file digest at the last checkpointed revision. */
  revision: string;
  cursor: number;
  batchChars: number;
  fastSuccesses: number;
  retryCount: number;
  failingBatchDigest: string | null;
  noProgressEntries: number;
  nextEligibleAt: number;
  outcome: ConsolidationOutcomeStatus;
  reason?: ConsolidationFailureCode;
  progress: {
    phase: MaintenanceProgress["phase"];
    done: number;
    total?: number;
  };
  owner: {
    token: string;
    pid: number;
    generation: number;
    startedAt: number;
  };
  pending?: ConsolidationPendingCommit;
  updatedAt: number;
}

export interface ConsolidationCheckpointRow {
  key: string;
  state: ConsolidationCheckpoint;
}

const VALID_PHASES: Readonly<Record<string, true>> = {
  discovering: true,
  indexing: true,
  consolidating: true,
  paused: true,
  failed: true,
  complete: true,
  recovering: true,
  idle: true,
};
const VALID_REASONS: Readonly<Record<string, true>> = {
  deadline: true,
  provider: true,
  storage: true,
  cancelled: true,
  invalid: true,
  unknown: true,
  "no-progress": true,
};
const VALID_OUTCOMES: Readonly<Record<string, true>> = {
  active: true,
  paused: true,
  complete: true,
  "no-progress": true,
  failed: true,
  cancelled: true,
  observed: true,
};
const VALID_TOOL_TARGETS: Readonly<Record<string, true>> = {
  memory: true,
  user: true,
  failure: true,
  project: true,
};
const VALID_MEMORY_TARGETS: Readonly<Record<string, true>> = { memory: true, user: true, failure: true };

export function consolidationIdentityHash(storageIdentity: string): string {
  return createHash("sha256").update(storageIdentity).digest("hex");
}

export function consolidationStatePrefix(identityHash: string, toolTarget: ConsolidationToolTarget): string {
  return `${CONSOLIDATION_STATE_KEY_PREFIX}${identityHash}:${toolTarget}:`;
}

export function consolidationStateKey(
  identityHash: string,
  toolTarget: ConsolidationToolTarget,
  openAt: number,
): string {
  return `${consolidationStatePrefix(identityHash, toolTarget)}${Math.trunc(openAt)}`;
}

function isFiniteNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isValidPending(value: unknown): value is ConsolidationPendingCommit {
  if (typeof value !== "object" || value === null) return false;
  const pending = value as Partial<ConsolidationPendingCommit>;
  return typeof pending.beforeRevision === "string"
    && typeof pending.afterRevision === "string"
    && isFiniteNonNegativeInteger(pending.nextCursor)
    && isFiniteNumber(pending.nextBatchChars)
    && pending.nextBatchChars > 0
    && isFiniteNonNegativeInteger(pending.nextFastSuccesses)
    && Array.isArray(pending.batchDigests)
    && pending.batchDigests.every((digest) => typeof digest === "string")
    && isFiniteNumber(pending.createdAt);
}

function isValidCheckpoint(value: unknown): value is ConsolidationCheckpoint {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Partial<ConsolidationCheckpoint>;
  if (state.version !== 1) return false;
  if (typeof state.identityHash !== "string" || !/^[0-9a-f]{64}$/.test(state.identityHash)) return false;
  if (state.target === undefined || VALID_MEMORY_TARGETS[state.target] !== true) return false;
  if (state.toolTarget === undefined || VALID_TOOL_TARGETS[state.toolTarget] !== true) return false;
  if (!isFiniteNumber(state.openAt)) return false;
  if (typeof state.revision !== "string") return false;
  if (!isFiniteNonNegativeInteger(state.cursor)) return false;
  if (!isFiniteNumber(state.batchChars) || state.batchChars <= 0) return false;
  if (!isFiniteNonNegativeInteger(state.fastSuccesses)) return false;
  if (!isFiniteNonNegativeInteger(state.retryCount)) return false;
  if (state.failingBatchDigest !== null && typeof state.failingBatchDigest !== "string") return false;
  if (!isFiniteNonNegativeInteger(state.noProgressEntries)) return false;
  if (!isFiniteNumber(state.nextEligibleAt)) return false;
  if (state.outcome === undefined || VALID_OUTCOMES[state.outcome] !== true) return false;
  if (state.reason !== undefined && VALID_REASONS[state.reason] !== true) return false;
  if (typeof state.progress !== "object" || state.progress === null) return false;
  const progress = state.progress as Partial<ConsolidationCheckpoint["progress"]>;
  if (typeof progress.phase !== "string" || VALID_PHASES[progress.phase] !== true) return false;
  if (!isFiniteNonNegativeInteger(progress.done)) return false;
  if (progress.total !== undefined && !isFiniteNonNegativeInteger(progress.total)) return false;
  if (typeof state.owner !== "object" || state.owner === null) return false;
  const owner = state.owner as Partial<ConsolidationCheckpoint["owner"]>;
  if (typeof owner.token !== "string" || owner.token.length === 0) return false;
  if (!isFiniteNonNegativeInteger(owner.pid) || owner.pid <= 0) return false;
  if (!isFiniteNonNegativeInteger(owner.generation)) return false;
  if (!isFiniteNumber(owner.startedAt)) return false;
  if (state.pending !== undefined && !isValidPending(state.pending)) return false;
  if (!isFiniteNumber(state.updatedAt)) return false;
  return true;
}

function parseCheckpoint(raw: string): ConsolidationCheckpoint | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isValidCheckpoint(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function requireDb(dbManager: DatabaseManager | null) {
  if (!dbManager) throw new Error("consolidation metadata storage is unavailable");
  return dbManager.getDb();
}

export interface ReadCheckpointResult {
  key: string;
  state: ConsolidationCheckpoint | null;
  malformed: boolean;
}

export function readConsolidationCheckpoint(dbManager: DatabaseManager | null, key: string): ReadCheckpointResult {
  const db = requireDb(dbManager);
  const row = db.prepare("SELECT value FROM extension_metadata WHERE key = ?").get(key) as
    { value: string } | undefined;
  if (!row) return { key, state: null, malformed: false };
  const state = parseCheckpoint(row.value);
  return state ? { key, state, malformed: false } : { key, state: null, malformed: true };
}

export function listConsolidationCheckpoints(
  dbManager: DatabaseManager | null,
  identityHash: string,
  toolTarget: ConsolidationToolTarget,
): ConsolidationCheckpointRow[] {
  const db = requireDb(dbManager);
  const prefix = consolidationStatePrefix(identityHash, toolTarget);
  const rows = db.prepare(
    "SELECT key, value FROM extension_metadata WHERE key LIKE ? ORDER BY key",
  ).all(`${prefix}%`) as Array<{ key: string; value: string }>;
  const result: ConsolidationCheckpointRow[] = [];
  for (const row of rows) {
    if (!row.key.startsWith(prefix)) continue;
    const state = parseCheckpoint(row.value);
    if (state) result.push({ key: row.key, state });
  }
  return result;
}

export function writeConsolidationCheckpoint(
  dbManager: DatabaseManager | null,
  key: string,
  state: ConsolidationCheckpoint,
): void {
  const db = requireDb(dbManager);
  const value = JSON.stringify(state);
  db.prepare("INSERT OR REPLACE INTO extension_metadata (key, value) VALUES (?, ?)").run(key, value);
}

export function deleteConsolidationCheckpoints(
  dbManager: DatabaseManager | null,
  identityHash: string,
  toolTarget: ConsolidationToolTarget,
): void {
  const db = requireDb(dbManager);
  const prefix = consolidationStatePrefix(identityHash, toolTarget);
  const rows = db.prepare("SELECT key FROM extension_metadata WHERE key LIKE ?").all(`${prefix}%`) as Array<{ key: string }>;
  const remove = db.prepare("DELETE FROM extension_metadata WHERE key = ?");
  for (const row of rows) {
    if (row.key.startsWith(prefix)) remove.run(row.key);
  }
}

export function deleteConsolidationCheckpoint(dbManager: DatabaseManager | null, key: string): void {
  const db = requireDb(dbManager);
  db.prepare("DELETE FROM extension_metadata WHERE key = ?").run(key);
}

/** Remove every checkpoint for this identity/target except the current one. */
export function deleteObsoleteConsolidationCheckpoints(
  dbManager: DatabaseManager | null,
  identityHash: string,
  toolTarget: ConsolidationToolTarget,
  keepKey: string,
): void {
  const db = requireDb(dbManager);
  const prefix = consolidationStatePrefix(identityHash, toolTarget);
  const rows = db.prepare("SELECT key FROM extension_metadata WHERE key LIKE ?").all(`${prefix}%`) as Array<{ key: string }>;
  const remove = db.prepare("DELETE FROM extension_metadata WHERE key = ?");
  for (const row of rows) {
    if (row.key !== keepKey && row.key.startsWith(prefix)) remove.run(row.key);
  }
}

function sanitizeProgress(
  progress: ConsolidationCheckpoint["progress"],
  reason: ConsolidationFailureCode | undefined,
  remote: boolean,
): MaintenanceProgress {
  const done = isFiniteNonNegativeInteger(progress.done) ? progress.done : 0;
  const total = isFiniteNonNegativeInteger(progress.total) ? progress.total : undefined;
  const safeReason = reason !== undefined && VALID_REASONS[reason] === true ? reason : undefined;
  return {
    phase: VALID_PHASES[progress.phase] === true ? progress.phase : "idle",
    done: total !== undefined ? Math.min(done, total) : done,
    ...(total !== undefined ? { total } : {}),
    remote,
    ...(safeReason !== undefined ? { reason: safeReason } : {}),
  };
}

/**
 * Durable progress for one target, validated against the open episode and a
 * fresh consolidation lease. Returns null when there is no locatable active
 * owner, the checkpoint is malformed, or storage is unavailable. Never throws.
 */
export async function readAutomaticConsolidationProgress(
  dbManager: DatabaseManager | null,
  store: MemoryStore,
  toolTarget: ConsolidationToolTarget,
): Promise<MaintenanceProgress | null> {
  if (!dbManager) return null;
  try {
    if (!fs.existsSync(consolidationLockDbPath())) return null;
    const memoryTarget: ConsolidationMemoryTarget = toolTarget === "project" ? "memory" : toolTarget;
    const identity = await store.getStorageIdentity(memoryTarget);
    const identityHash = consolidationIdentityHash(identity);
    const episode = (await readEpisodeRow(store, identity));
    if (!episode) return null;
    const key = consolidationStateKey(identityHash, toolTarget, episode.openAt);
    const { state } = readConsolidationCheckpoint(dbManager, key);
    if (!state || state.openAt !== episode.openAt || state.toolTarget !== toolTarget) return null;
    const context = consolidationLockContextFor(identity, memoryTarget, toolTarget);
    let fresh = false;
    try {
      fresh = context.coordinator.isCurrentOwner(context.key, state.owner.token, consolidationLockStaleMs());
    } catch {
      fresh = false;
    }
    if (!fresh) return null;
    return sanitizeProgress(state.progress, state.reason, state.owner.pid !== process.pid);
  } catch {
    return null;
  }
}

async function readEpisodeRow(
  store: MemoryStore,
  identity: string,
): Promise<{ openAt: number; cooldownUntil: number } | null> {
  const row = (await readOverflowEpisodes(store.getMemoryDir()))[identity];
  if (!row || row.openAt === null) return null;
  return { openAt: row.openAt, cooldownUntil: row.cooldownUntil };
}

// Process-local sanitized progress lets /memory-maintenance peek without
// activating storage. It is only a cache of our own callback emissions.
const localProgress = new Map<string, MaintenanceProgress>();

function localProgressKey(store: MemoryStore, toolTarget: ConsolidationToolTarget): string {
  return `${store.getMemoryDir()}\0${toolTarget}`;
}

export function recordLocalAutomaticConsolidationProgress(
  store: MemoryStore,
  toolTarget: ConsolidationToolTarget,
  progress: MaintenanceProgress,
): void {
  localProgress.set(localProgressKey(store, toolTarget), { ...progress });
}

export function clearLocalAutomaticConsolidationProgress(
  store: MemoryStore,
  toolTarget: ConsolidationToolTarget,
): void {
  localProgress.delete(localProgressKey(store, toolTarget));
}

/** Synchronous no-I/O peek at this process's last emitted sanitized progress. */
export function peekAutomaticConsolidationProgress(
  store: MemoryStore,
  toolTarget: ConsolidationToolTarget,
): MaintenanceProgress | null {
  const progress = localProgress.get(localProgressKey(store, toolTarget));
  return progress ? { ...progress } : null;
}
