/**
 * MemoryStore — core persistent memory with file-backed storage.
 * Ported from hermes-agent/tools/memory_tool.py (MemoryStore class).
 *
 * Design:
 * - Two stores: MEMORY.md (agent notes) and USER.md (user profile)
 * - §-delimited entries with character limits
 * - Frozen snapshot at load time for system prompt (preserves Pi's prompt cache)
 * - Atomic writes via temp file + fs.rename()
 * - Content scanning before any write
 */

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scanContent } from "./content-scanner.ts";
import { fenceMemoryContext } from "../prompt-context.ts";
import { normalizeMemoryLookupText, stripPatchSearchPrefix } from "./memory-lookup.ts";
import {
  ENTRY_DELIMITER,
  DEFAULT_MEMORY_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  DEFAULT_OVERFLOW_GRACE_MS,
  DEFAULT_OVERFLOW_COOLDOWN_MS,
  DEFAULT_FAILURE_INJECTION_MAX_AGE_DAYS,
  DEFAULT_FAILURE_INJECTION_MAX_ENTRIES,
  FAILURE_FILE,
  MEMORY_FILE,
  USER_FILE,
} from "../constants.ts";
import type {
  MemoryConfig,
  MemoryResult,
  MemorySnapshot,
  ConsolidationResult,
  MemoryCategory,
  MemoryMutationOperation,
  MemoryOverflowStrategy,
} from "../types.ts";
import { AGENT_ROOT } from "../paths.ts";
import { canonicalMarkdownIdentity, withMarkdownMutationLock } from "./markdown-mutation-lock.ts";
import { readOverflowEpisodes, updateOverflowEpisodes } from "./overflow-episodes.ts";
import {
  decodeArtifactEntries,
  decodeMemoryEntry,
  memoryEntryIdentity,
  memoryEntryId,
  recoveryArtifactPattern,
  retiredArtifactPattern,
  conflictArtifactPattern,
} from "./memory-artifacts.ts";
import {
  MEMORY_LEDGER_FILE,
  MEMORY_LEDGER_STALE_FILE,
  MemoryLedgerAppendError,
  MemoryLedgerKeyError,
  MemoryLedgerRotationError,
  appendMemoryLedger,
  ensureMemoryLedgerKey,
  memoryLedgerRecord,
  readMemoryLedger,
  type MemoryLedgerRecord,
  type MemoryLedgerState,
} from "./entry-ledger.ts";

const MAX_EXTERNAL_WRITE_RETRIES = 2;
const RECOVERY_ACTIVE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const RECOVERY_SNAPSHOT_MIN_INTERVAL_MS = 60 * 60 * 1000;
const RECOVERY_MAX_COUNT = 32;
const RECOVERY_MAX_BYTES = 64 * 1024 * 1024;
const RETIRED_RECOVERY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const RETIRED_RECOVERY_MAX_COUNT = 32;
const RETIRED_RECOVERY_MAX_BYTES = 64 * 1024 * 1024;
const CONFLICT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const CONFLICT_MAX_COUNT = 32;
const CONFLICT_MAX_BYTES = 64 * 1024 * 1024;

/** Sentences of a one-line entry: split after `.` `!` `?` `;` plus whitespace, or after CJK end punctuation. */
function splitSentences(line: string): string[] {
  return line.split(/(?<=[.!?;])\s+|(?<=[。！？；])/u).map((sentence) => sentence.trim()).filter(Boolean);
}

class ExternalMemoryWriteConflict extends Error {}

export type MaintenanceFailureCode = "lock_failed" | "read_failed" | "prune_failed";
export interface RecoveryPruneCounts {
  absentEntryArtifactsRetained: number;
  absentEntryArtifactsDropped: number;
}

export class MemoryMaintenanceError extends Error {
  constructor(readonly code: MaintenanceFailureCode, cause?: unknown) {
    super(cause instanceof Error ? cause.message : "Memory maintenance failed");
    this.name = "MemoryMaintenanceError";
  }
}

type PendingLedgerEntry = {
  target: "memory" | "user" | "failure";
  op: "ack" | "remove" | "evict";
  raw: string;
};
type PlannedMutation = MemoryResult & {
  nextEntries?: string[];
  /** Entries this plan dropped to stay within the limit, kept raw so the ledger can hash them. */
  evictedRaw?: string[];
};
type AttemptPin = { before: string[]; entries: string[]; expectedFingerprint: string; publishedFingerprint?: string };
type PublicationCheck = {
  before: string[];
  after: string[];
  /** Identities the plan dropped on its own, which are recorded as `evict`, never `remove`. */
  evictions?: Set<string>;
  publishedFingerprint?: string;
  exactFingerprint?: boolean;
};

/** Result of one lifecycle-boundary overflow sweep (see `runAutomaticSweep`). */
export interface OverflowSweepResult {
  /** Episodes past their grace window that were acted on this pass. */
  attempted: number;
  /** Episodes whose consolidation completed successfully. */
  consolidated: number;
  /** Episodes left eligible for a later session (paused, cancelled, observed). */
  deferred: number;
  /** Episodes that terminally failed or proved unproductive this pass. */
  failed: number;
  /** Human-readable, advisory-only notes for whoever logs the sweep. */
  notes: string[];
}

export interface ConsolidationEditInput {
  action: "add" | "replace" | "remove";
  oldText?: string;
  content?: string;
  oldDigest?: string;
}

export interface ConsolidationPendingCommit {
  beforeRevision: string;
  afterRevision: string;
  nextCursor: number;
  nextBatchChars: number;
  nextFastSuccesses: number;
  batchDigests: string[];
  createdAt: number;
}

export interface ConsolidationCommitInfo {
  entriesBefore: string[];
  entriesAfter: string[];
  rawEntriesBefore: string[];
  rawEntriesAfter: string[];
  usageBefore: number;
  usageAfter: number;
  revisionBefore: string;
  revisionAfter: string;
}

export interface ConsolidationCommitOptions {
  expectedRevision: string;
  presentedEntries: string[];
  cursor: number;
  signal?: AbortSignal;
  validateOwnership?: () => boolean | Promise<boolean>;
  onBeforePublish?: (pending: ConsolidationPendingCommit) => Promise<void> | void;
  onAfterPublish?: (info: ConsolidationCommitInfo & { pending: ConsolidationPendingCommit }) => Promise<void> | void;
  nextCursor: (info: { cursor: number; entriesBefore: string[]; entriesAfter: string[] }) => number;
  nextBatchChars: number;
  nextFastSuccesses: number;
}

export type ConsolidationCommitReason =
  | "stale"
  | "unsafe"
  | "invalid"
  | "no-shrink"
  | "not-owner"
  | "storage"
  | "cancelled";

export type ConsolidationCommitOutcome =
  | {
    ok: true;
    info: ConsolidationCommitInfo;
    pending: ConsolidationPendingCommit;
    warning?: string;
    finalized: boolean;
  }
  | {
    ok: false;
    reason: ConsolidationCommitReason;
    message?: string;
  };

export interface ConsolidationTargetState {
  filePath: string;
  revision: string;
  rawEntries: string[];
  entries: string[];
  usage: number;
  goal: number;
}

export class MemoryStore {
  private memoryEntries: string[] = [];
  private userEntries: string[] = [];
  private failureEntries: string[] = [];
  private fileFingerprints: Record<string, string> = {};
  private storagePaths: Partial<Record<"memory" | "user" | "failure", string>> = {};
  private attemptPins: Partial<Record<"memory" | "user" | "failure", AttemptPin>> = {};
  private snapshot: MemorySnapshot = { memory: "", user: "" };
  private consolidator: ((target: "memory" | "user" | "failure", signal?: AbortSignal) => Promise<ConsolidationResult>) | null = null;
  private overflowSince: Partial<Record<"memory" | "user" | "failure", number>> = {};
  private mutationObserver: ((target: "memory" | "user" | "failure", entries: string[]) => Promise<string | null | undefined>) | null = null;
  private ledgerState: MemoryLedgerState | null = null;
  private ledgerStampValue: string | undefined;
  /** Records one mutation queued; each mutation drains only its own buffer. */
  private ledgerBuffer(): PendingLedgerEntry[] {
    return [];
  }

  constructor(private config: MemoryConfig) {}

  /**
   * Inject a consolidation function (avoids circular imports).
   * Called from index.ts after both store and pi are available.
   */
  setConsolidator(fn: (target: "memory" | "user" | "failure", signal?: AbortSignal) => Promise<ConsolidationResult>): void {
    this.consolidator = fn;
  }

  setMutationObserver(
    fn: (target: "memory" | "user" | "failure", entries: string[]) => Promise<string | null | undefined>,
  ): void {
    this.mutationObserver = fn;
  }

  // ─── Path helpers ───

  private get memoryDir(): string {
    return this.config.memoryDir ?? path.join(AGENT_ROOT, "pi-hermes-memory");
  }

  private pathFor(target: "memory" | "user" | "failure"): string {
    if (target === "user") return path.join(this.memoryDir, USER_FILE);
    if (target === "failure") return path.join(this.memoryDir, FAILURE_FILE);
    return path.join(this.memoryDir, MEMORY_FILE);
  }

  async getStorageIdentity(target: "memory" | "user" | "failure"): Promise<string> {
    return this.resolveStoragePath(target);
  }

  getMemoryDir(): string {
    return this.memoryDir;
  }

  /** Public gate for the automatic sweep runner and tests. */
  isOverflowSweepEnabled(): boolean {
    return this.overflowSweepEnabled();
  }

  async readOpenOverflowEpisode(
    target: "memory" | "user" | "failure",
  ): Promise<{ identity: string; episode: { openAt: number; cooldownUntil: number } } | null> {
    return this.openOverflowEpisode(target);
  }

  private async resolveStoragePath(target: "memory" | "user" | "failure"): Promise<string> {
    const cached = this.storagePaths[target];
    if (cached) return cached;
    const resolved = await canonicalMarkdownIdentity(this.pathFor(target));
    this.storagePaths[target] = resolved;
    return resolved;
  }

  private entriesFor(target: "memory" | "user" | "failure"): string[] {
    if (target === "user") return this.userEntries;
    if (target === "failure") return this.failureEntries;
    return this.memoryEntries;
  }

  private setEntries(target: "memory" | "user" | "failure", entries: string[]): void {
    if (target === "user") this.userEntries = entries;
    else if (target === "failure") this.failureEntries = entries;
    else this.memoryEntries = entries;
  }

  private charLimit(target: "memory" | "user" | "failure"): number {
    if (target === "failure") return this.config.memoryCharLimit * 2; // Failures get more space
    return target === "user" ? this.config.userCharLimit : this.config.memoryCharLimit;
  }

  /**
   * Public read for consolidation tooling: the char budget this target is held
   * to (failure tier is 2× the memory limit). Chunked consolidation stops at
   * this goal instead of its own prompt budget, so a 2×-tier store is not
   * over-merged down to a single slice size.
   */
  capacityGoal(target: "memory" | "user" | "failure"): number {
    return this.charLimit(target);
  }

  /**
   * Public read for consolidation tooling: the store's current size in the
   * SAME units the cap enforces (encoded entries, metadata included). The
   * chunked loop measures progress against capacityGoal() in these units —
   * prompt-side chars are metadata-stripped and would under-report by ~40
   * chars per entry, letting consolidation declare success while the
   * triggering add still fails.
   */
  capacityUsage(target: "memory" | "user" | "failure"): number {
    return this.charCount(target);
  }
  private get capEnforced(): boolean {
    return this.config.memoryMode !== "policy-only";
  }

  private charCount(target: "memory" | "user" | "failure"): number {
    const entries = this.entriesFor(target);
    return entries.length ? entries.join(ENTRY_DELIMITER).length : 0;
  }

  private memoryOverflowStrategy(): MemoryOverflowStrategy {
    return this.config.memoryOverflowStrategy ?? (this.config.autoConsolidate ? "auto-consolidate" : "reject");
  }
  private overflowGraceMs(): number {
    const configured = this.config.overflowGraceMs;
    return Number.isFinite(configured) && configured !== undefined && configured >= 0
      ? configured
      : DEFAULT_OVERFLOW_GRACE_MS;
  }

  private clearOverflow(target: "memory" | "user" | "failure"): void {
    delete this.overflowSince[target];
  }

  private overflowGraceActive(target: "memory" | "user" | "failure"): boolean {
    const since = this.overflowSince[target];
    return since !== undefined && Date.now() - since < this.overflowGraceMs();
  }

  // ─── Overflow episodes (policy-only, #284) ───
  //
  // `overflowSince` above is cap-enforced bookkeeping: it is stamped only when a
  // write is refused for being over the Markdown cap, and reset on the next
  // successful write. Policy-only writes always succeed, so that window can
  // never be open there. The episode below is the policy-only equivalent, and
  // it is the same `overflowGraceMs()` window — see `runAutomaticSweep`.

  /**
   * Whether the policy-only overflow path is live for this store. Keeps the
   * single `capEnforced` predicate as the source of truth, and reuses the same
   * `memoryOverflowStrategy()` + consolidator gates the cap-enforced path uses:
   * `reject`/`fifo-evict` are legacy-only semantics, and with no consolidator
   * registered an episode would never be acted on.
   */
  private overflowSweepEnabled(): boolean {
    return !this.capEnforced
      && this.consolidator !== null
      && this.memoryOverflowStrategy() === "auto-consolidate";
  }

  private overflowCooldownMs(): number {
    return DEFAULT_OVERFLOW_COOLDOWN_MS;
  }

  /**
   * Record the overflow episode for one target after a successful mutation.
   *
   * The number compared is `charCount(target)` against `charLimit(target)` —
   * the same encoded-character measure (metadata included) the cap enforces:
   * `memoryCharLimit`, `userCharLimit`, or 2× `memoryCharLimit` for the failure
   * tier. Policy-only deliberately does not hold the Markdown export cap
   * (#218/#221/#248), so being over this goal is a budget question, not a
   * defect; this episode is how that budget is spent.
   *
   * This is a crossing test, not a state test: being over the goal does not
   * open a new episode while one is already open, and the cooldown stamped by
   * a terminal automatic sweep bounds how often a fresh one may arm. Closing
   * happens as soon as the store is back at or below the goal.
   *
   * Episode bookkeeping never fails a memory write — the caller has already
   * landed it.
   */
  private async settleOverflowEpisode(target: "memory" | "user" | "failure"): Promise<void> {
    try {
      const identity = await this.getStorageIdentity(target);
      const overGoal = this.charCount(target) > this.charLimit(target);
      await updateOverflowEpisodes(this.memoryDir, (state) => {
        const episode = state[identity];
        if (!overGoal) {
          if (episode && episode.openAt !== null) {
            state[identity] = { ...episode, openAt: null };
          }
          return;
        }
        if (episode && episode.openAt !== null) return; // already open — this is the fix
        const now = Date.now();
        if (episode && now < episode.cooldownUntil) return; // cooling down
        state[identity] = { openAt: now, cooldownUntil: episode?.cooldownUntil ?? 0 };
      });
    } catch {
      // Advisory only: the write already landed, so a sidecar failure must not
      // surface as a memory error.
    }
  }

  /**
   * True when an overflow episode is recorded and not yet acted on. Entry is
   * only meaningful while a gate is open, so the caller decides.
   */
  private async openOverflowEpisode(
    target: "memory" | "user" | "failure",
  ): Promise<{ identity: string; episode: { openAt: number; cooldownUntil: number } } | null> {
    const identity = await this.getStorageIdentity(target);
    const state = await readOverflowEpisodes(this.memoryDir);
    const episode = state[identity];
    if (!episode || episode.openAt === null) return null;
    return { identity, episode: { openAt: episode.openAt, cooldownUntil: episode.cooldownUntil } };
  }

  /**
   * Advisory appended to a successful policy-only write that left the store over
   * its goal. It is a note, never an error: the write landed, and consolidation
   * is deliberately not on this path (#284).
   */
  private async overflowAdvisory(target: "memory" | "user" | "failure"): Promise<string | null> {
    try {
      const usage = this.charCount(target);
      const goal = this.charLimit(target);
      if (usage <= goal) return null;
      const base = `Over the policy-only budget (${usage}/${goal} chars) — `;
      const identity = await this.getStorageIdentity(target);
      const episode = (await readOverflowEpisodes(this.memoryDir))[identity];
      if (episode && episode.openAt !== null) {
        return `${base}an overflow episode is recorded; auto-consolidation runs at the next session start, not on this write.`;
      }
      if (episode && episode.cooldownUntil > Date.now()) {
        return `${base}consolidation ran recently, so the next episode arms after the cooldown; nothing is consolidated inline.`;
      }
      return `${base}consolidation is never run inline on a write.`;
    } catch {
      return null;
    }
  }

  /** Grace window applied to policy-only overflow episodes (see runAutomaticSweep). */
  overflowGraceWindowMs(): number {
    return this.overflowGraceMs();
  }

  overflowCooldownWindowMs(): number {
    return this.overflowCooldownMs();
  }

  /** Read the authoritative target file without touching the frozen snapshot. */
  async readTargetForConsolidation(target: "memory" | "user" | "failure"): Promise<ConsolidationTargetState> {
    const filePath = await this.resolveStoragePath(target);
    const state = await this.readFileState(filePath);
    const rawEntries = [...state.entries];
    return {
      filePath,
      revision: state.fingerprint,
      rawEntries,
      entries: [...new Set(rawEntries.map((entry) => this.stripMetadata(entry)))],
      usage: rawEntries.length ? rawEntries.join(ENTRY_DELIMITER).length : 0,
      goal: this.charLimit(target),
    };
  }

  /**
   * Validate and atomically publish one automatic proposal batch.
   *
   * The Markdown mutation lock is held for the entire check → pending record
   * → publish → finalize sequence, so takeover, concurrent writes and commit
   * serialize on the same short lock. `validateOwnership` must check the
   * caller's consolidation lease token under that lock. Entry text never goes
   * into the pending record.
   */
  async commitConsolidationEdits(
    target: "memory" | "user" | "failure",
    edits: readonly ConsolidationEditInput[],
    options: ConsolidationCommitOptions,
  ): Promise<ConsolidationCommitOutcome> {
    const storagePath = await this.resolveStoragePath(target);
    const buffer = this.ledgerBuffer();
    let outcome: ConsolidationCommitOutcome | undefined;
    try {
      outcome = await withMarkdownMutationLock(storagePath, async () => {
      if (options.signal?.aborted) return { ok: false, reason: "cancelled" };
      if (options.validateOwnership && !(await options.validateOwnership())) {
        return { ok: false, reason: "not-owner" };
      }
      const state = await this.readFileState(storagePath);
      if (state.fingerprint !== options.expectedRevision) {
        return { ok: false, reason: "stale" };
      }
      const rawEntriesBefore = [...state.entries];
      const entriesBefore = rawEntriesBefore.map((entry) => this.stripMetadata(entry));
      const presented = options.presentedEntries;
      const presentedSet = new Set(presented);

      // Exact batch identities must still exist. Host-side duplicate disk rows
      // are treated as one logical entry: removing it removes all copies and
      // replacing it collapses them to one.
      for (const entry of presented) {
        const matches = entriesBefore.filter((candidate) => candidate === entry).length;
        if (matches === 0) return { ok: false, reason: "stale" };
      }
      if (presentedSet.size !== presented.length) {
        return { ok: false, reason: "unsafe", message: "presented batch contains duplicate entries" };
      }

      let plannedRaw = [...rawEntriesBefore];
      const referenced = new Set<string>();
      const today = new Date().toISOString().split("T")[0];

      for (const edit of edits) {
        if (edit.action === "add") {
          const content = edit.content?.trim() ?? "";
          if (!content) return { ok: false, reason: "invalid", message: "add requires content" };
          const scanError = scanContent(content);
          if (scanError) return { ok: false, reason: "unsafe", message: scanError };
          const delimiterError = this.delimiterError(content);
          if (delimiterError) return { ok: false, reason: "unsafe", message: delimiterError };
          if (plannedRaw.some((entry) => this.stripMetadata(entry) === content)) {
            return { ok: false, reason: "unsafe", message: "add would duplicate an existing entry" };
          }
          plannedRaw.push(this.encodeEntry(content, today, today));
          continue;
        }

        const oldText = typeof edit.oldText === "string" ? edit.oldText : "";
        if (!oldText || !presentedSet.has(oldText)) {
          return { ok: false, reason: "unsafe", message: "edit references an entry outside the presented batch" };
        }
        if (edit.oldDigest !== undefined
          && edit.oldDigest !== createHash("sha256").update(oldText).digest("hex")) {
          return { ok: false, reason: "unsafe", message: "edit digest does not match its entry reference" };
        }
        if (referenced.has(oldText)) {
          return { ok: false, reason: "unsafe", message: "edit references the same entry more than once" };
        }
        const matches = plannedRaw.filter((entry) => this.stripMetadata(entry) === oldText);
        if (matches.length === 0) {
          return { ok: false, reason: "stale", message: "edit no longer matches a current entry" };
        }
        referenced.add(oldText);

        if (edit.action === "remove") {
          plannedRaw = plannedRaw.filter((entry) => this.stripMetadata(entry) !== oldText);
          continue;
        }

        const content = edit.content?.trim() ?? "";
        if (!content) return { ok: false, reason: "invalid", message: "replace requires content" };
        const scanError = scanContent(content);
        if (scanError) return { ok: false, reason: "unsafe", message: scanError };
        const delimiterError = this.delimiterError(content);
        if (delimiterError) return { ok: false, reason: "unsafe", message: delimiterError };
        if (plannedRaw.some((entry) => this.stripMetadata(entry) !== oldText && this.stripMetadata(entry) === content)) {
          return { ok: false, reason: "unsafe", message: "replacement would duplicate an existing entry" };
        }
        const firstIndex = plannedRaw.findIndex((entry) => this.stripMetadata(entry) === oldText);
        const copies = new Map(matches.map((entry) => {
          const decoded = this.decodeEntry(entry);
          return [target === "failure" ? decoded.project : null, decoded] as const;
        }));
        const encoded = [...copies.values()].map((decoded) =>
          this.encodeEntry(content, decoded.created, today, decoded.project ?? undefined));
        plannedRaw = plannedRaw.flatMap((entry, index) => {
          if (this.stripMetadata(entry) !== oldText) return [entry];
          return index === firstIndex ? encoded : [];
        });
      }

      const usageBefore = rawEntriesBefore.length ? rawEntriesBefore.join(ENTRY_DELIMITER).length : 0;
      const usageAfter = plannedRaw.length ? plannedRaw.join(ENTRY_DELIMITER).length : 0;
      if (usageAfter >= usageBefore) {
        return { ok: false, reason: "no-shrink" };
      }

      const entriesAfter = plannedRaw.map((entry) => this.stripMetadata(entry));
      const beforeRevision = state.fingerprint;
      const afterRevision = this.fingerprint(plannedRaw.join(ENTRY_DELIMITER));
      const computedNextCursor = Math.max(0, Math.trunc(options.nextCursor({
        cursor: options.cursor,
        entriesBefore,
        entriesAfter,
      })));
      const nextCursor = entriesAfter.length === 0 ? 0 : computedNextCursor % entriesAfter.length;
      const pending: ConsolidationPendingCommit = {
        beforeRevision,
        afterRevision,
        nextCursor,
        nextBatchChars: options.nextBatchChars,
        nextFastSuccesses: options.nextFastSuccesses,
        batchDigests: presented.map((entry) => createHash("sha256").update(entry).digest("hex")),
        createdAt: Date.now(),
      };

      if (options.onBeforePublish) {
        try {
          await options.onBeforePublish(pending);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("consolidation-fenced:")) {
            return { ok: false, reason: "not-owner" };
          }
          return { ok: false, reason: "storage" };
        }
      }
      if (options.signal?.aborted) return { ok: false, reason: "cancelled" };
      // Re-check after the hook: a suspended owner resumed here must not
      // publish after a takeover, and takeover/commit serialize on this same
      // mutation lock.
      if (options.validateOwnership && !(await options.validateOwnership())) {
        return { ok: false, reason: "not-owner" };
      }

      const pin: AttemptPin = {
        before: rawEntriesBefore,
        entries: plannedRaw,
        expectedFingerprint: beforeRevision,
      };
      this.attemptPins[target] = pin;
      try {
        this.setEntries(target, [...plannedRaw]);
        await this.saveToDisk(target);
        this.recordConsolidationLedger(target, rawEntriesBefore, plannedRaw, buffer);
      } catch (error) {
        delete this.fileFingerprints[storagePath];
        try {
          const latest = await this.readFileState(storagePath);
          this.setEntries(target, [...new Set(latest.entries)]);
          this.fileFingerprints[storagePath] = latest.fingerprint;
        } catch {
          // The caller reloads from disk after any failed commit.
        }
        if (error instanceof ExternalMemoryWriteConflict) {
          return { ok: false, reason: "stale" };
        }
        return { ok: false, reason: "storage" };
      } finally {
        delete this.attemptPins[target];
      }

      let warning: string | undefined;
      if (this.mutationObserver) {
        try {
          const observed = await this.mutationObserver(target, [...plannedRaw]);
          if (observed) warning = observed;
        } catch (error) {
          warning = `SQLite sync failed after consolidation: ${String(error).slice(0, 200)}`;
        }
      }

      const info: ConsolidationCommitInfo = {
        entriesBefore,
        entriesAfter,
        rawEntriesBefore,
        rawEntriesAfter: [...plannedRaw],
        usageBefore,
        usageAfter,
        revisionBefore: beforeRevision,
        revisionAfter: afterRevision,
      };
      let finalized = true;
      if (options.onAfterPublish) {
        try {
          await options.onAfterPublish({ ...info, pending });
        } catch {
          finalized = false;
        }
      }
        return { ok: true, info, pending, ...(warning ? { warning } : {}), finalized };
      });
    } finally {
      const ledgerWarning = await this.flushLedgerMutation(buffer);
      if (outcome?.ok && ledgerWarning) {
        outcome = { ...outcome, warning: outcome.warning ? `${outcome.warning} ${ledgerWarning}` : ledgerWarning };
      }
    }
    return outcome ?? { ok: false, reason: "storage" };
  }

  /**
   * Record what a consolidation changed. Its drops are the tool rewriting memory on
   * its own, so they are `evict`; a replacement's new text is a fresh acknowledgement.
   */
  private recordConsolidationLedger(
    target: "memory" | "user" | "failure",
    beforeRaw: string[],
    afterRaw: string[],
    buffer: PendingLedgerEntry[],
  ): void {
    const before = new Set(beforeRaw.map((entry) => this.entryIdentity(entry)));
    const after = new Set(afterRaw.map((entry) => this.entryIdentity(entry)));
    for (const entry of afterRaw) {
      if (!before.has(this.entryIdentity(entry))) buffer.push({ target, op: "ack", raw: entry });
    }
    for (const entry of beforeRaw) {
      if (!after.has(this.entryIdentity(entry))) buffer.push({ target, op: "evict", raw: entry });
    }
  }

  // ─── Load from disk ───

  async loadFromDisk(): Promise<void> {
    await this.refreshFromDisk();
    // Capture frozen snapshot for system prompt injection
    // Strip metadata comments — the LLM doesn't need to see timestamps
    const strippedMemory = this.memoryEntries.map((e) => this.stripMetadata(e));
    const strippedUser = this.userEntries.map((e) => this.stripMetadata(e));
    this.snapshot = {
      memory: this.renderBlock("memory", strippedMemory),
      user: this.renderBlock("user", strippedUser),
    };
  }

  /**
   * Reload entries and fingerprints from disk without changing the frozen
   * system-prompt snapshot. Automatic maintenance uses this so a merge landed
   * mid-session becomes visible to tools without invalidating Pi's prompt
   * cache.
   */
  async refreshFromDisk(): Promise<void> {
    await fs.mkdir(this.memoryDir, { recursive: true });
    for (const target of ["memory", "user", "failure"] as const) {
      const filePath = await this.resolveStoragePath(target);
      const state = await this.readFileState(filePath);
      this.setEntries(target, [...new Set(state.entries)]);
      this.fileFingerprints[filePath] = state.fingerprint;
    }
  }

  /**
   * Enforce snapshot retention for every target of this store without a
   * write (#202). A store that stops being written never reaches saveToDisk,
   * so its .recovery-* and .retired-* artifacts only converge here.
   */
  async maintainRecoveryFiles(): Promise<RecoveryPruneCounts> {
    const totals: RecoveryPruneCounts = { absentEntryArtifactsRetained: 0, absentEntryArtifactsDropped: 0 };
    for (const target of ["memory", "user", "failure"] as const) {
      const filePath = await this.resolveStoragePath(target);
      let stage: MaintenanceFailureCode = "lock_failed";
      try {
        await withMarkdownMutationLock(filePath, async () => {
          stage = "read_failed";
          const liveState = await this.readFileState(filePath);
          stage = "prune_failed";
          const counts = await this.pruneRecoveryFiles(filePath, 0, liveState.entries, true, target);
          totals.absentEntryArtifactsRetained += counts?.absentEntryArtifactsRetained ?? 0;
          totals.absentEntryArtifactsDropped += counts?.absentEntryArtifactsDropped ?? 0;
        });
      } catch (error) {
        if (error instanceof MemoryMaintenanceError) throw error;
        throw new MemoryMaintenanceError(stage, error);
      }
    }
    return totals;
  }

  // ─── CRUD ───

  async add(target: "memory" | "user" | "failure", content: string, signal?: AbortSignal): Promise<MemoryResult> {
    return this.addWithConsolidation(target, content, signal, 1, "Entry added.");
  }

  async addFailure(content: string, options: {
    category: MemoryCategory;
    failureReason?: string;
    toolState?: string;
    correctedTo?: string;
    project?: string;
    signal?: AbortSignal;
  }): Promise<MemoryResult> {
    const failureText = this.buildFailureMemoryText(content, options);
    return this.addWithConsolidation(
      "failure", failureText, options.signal, 1, "Failure memory saved: " + options.category, options.project,
    );
  }

  getFailureEntries(maxAgeDays = 7): string[] {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - maxAgeDays);
    const cutoffStr = cutoff.toISOString().split("T")[0];

    return this.failureEntries
      .filter((entry) => {
        const decoded = this.decodeEntry(entry);
        return decoded.created >= cutoffStr;
      })
      .map((entry) => this.stripMetadata(entry));
  }

  private planAdd(
    target: "memory" | "user" | "failure",
    entries: string[],
    content: string,
    addedMessage: string,
    project: string | undefined,
  ): PlannedMutation {
    content = content.trim();
    if (!content) return { success: false, error: "Content cannot be empty." };

    const scanError = scanContent(content);
    if (scanError) return { success: false, error: scanError };
    const delimiterError = this.delimiterError(content);
    if (delimiterError) return { success: false, error: delimiterError };

    const limit = this.charLimit(target);

    // Check for duplicate — strip metadata from existing entries before comparing
    const normalizedProject = project?.trim() || null;
    const duplicate = entries.some((entry) => {
      const decoded = this.decodeEntry(entry);
      return decoded.text === content
        && (target !== "failure" || decoded.project === normalizedProject);
    });
    if (duplicate) {
      return { success: true, message: "Entry already exists (no duplicate added)." };
    }

    // Encode metadata: both dates = today
    const today = new Date().toISOString().split("T")[0];
    const encoded = this.encodeEntry(content, today, today, project);

    const newTotal = [...entries, encoded].join(ENTRY_DELIMITER).length;
    if (this.capEnforced && newTotal > limit) {
      this.overflowSince[target] ??= Date.now();
      const strategy = this.memoryOverflowStrategy();

      if (strategy === "fifo-evict") {
        return this.planFifoEviction(target, entries, encoded, content.length, limit);
      }

      return this.memoryFullError(target, entries, content.length);
    }

    return { success: true, message: addedMessage, nextEntries: [...entries, encoded] };
  }

  private async addWithConsolidation(
    target: "memory" | "user" | "failure",
    content: string,
    signal: AbortSignal | undefined,
    retriesLeft: number,
    addedMessage: string,
    project?: string,
  ): Promise<MemoryResult> {
    const result = await this.runTargetMutation(
      target,
      (entries) => this.planAdd(target, entries, content, addedMessage, project),
      signal,
    );
    // Policy-only mode never returns the "Memory at …" error (capEnforced is
    // false there — #218/#221), so without this the overflow trigger is dead
    // code in the shipped default mode and the store grows unbounded. The
    // write has already landed; the episode is recorded here and the LLM
    // consolidation runs at the next lifecycle boundary (#284), never inline.
    if (result.success && this.overflowSweepEnabled()) {
      const advisory = await this.overflowAdvisory(target);
      if (advisory) {
        return { ...result, message: `${result.message ?? "Entry added."} ${advisory}` };
      }
      return result;
    }

    if (
      result.success
      || retriesLeft <= 0
      || this.memoryOverflowStrategy() !== "auto-consolidate"
      || !this.consolidator
      || !result.error?.startsWith("Memory at ")
    ) {
      return result;
    }
    if (this.overflowGraceActive(target)) {
      return {
        ...result,
        error: `${result.error} Automatic consolidation is deferred for ${this.overflowGraceMs()}ms after overflow so you can consolidate '${target}' manually first — retry after the grace window.`,
      };
    }

    // Every failure mode (lock contention, spawn failure, non-zero exit, timeout
    // kill) used to be swallowed here and present identically to a plain capacity
    // error, making the auto path impossible to diagnose from outside (#135).
    const consolidation = await this.consolidator(target, signal).catch(
      (err): ConsolidationResult => ({ consolidated: false, error: `consolidator threw ${String(err).slice(0, 200)}` }),
    );
    if (consolidation.deferred) {
      // Lock contention, not breakage — another session is consolidating this
      // target right now. Tell the model to retry instead of reporting a
      // failed consolidation it can do nothing about (#144).
      return {
        ...result,
        error: `${result.error} Another session is consolidating '${target}' right now, so this entry was not saved — retry in a moment.`,
      };
    }
    if (!consolidation.consolidated) {
      const reason = consolidation.error || "no reason reported";
      return { ...result, error: `${result.error} Auto-consolidation attempted but failed: ${reason}` };
    }

    try {
      await this.loadFromDisk();
    } catch (err) {
      return { ...result, error: `${result.error} Auto-consolidation succeeded but reloading memory failed: ${String(err).slice(0, 200)}` };
    }

    const retried = await this.addWithConsolidation(target, content, signal, retriesLeft - 1, addedMessage, project);
    if (retried.success || !retried.error?.startsWith("Memory at ")) return retried;
    const partialNote = consolidation.partial
      ? ` Consolidation is incomplete: ${consolidation.error ?? "retrigger consolidation to continue"}.`
      : " Auto-consolidation ran but did not free enough space.";
    return { ...retried, error: `${retried.error}${partialNote}` };
  }

  private planFifoEviction(
    target: "memory" | "user" | "failure",
    entries: string[],
    encoded: string,
    contentLength: number,
    limit: number,
  ): PlannedMutation {
    if (encoded.length > limit) {
      return this.memoryFullError(target, entries, contentLength);
    }

    const remaining = [...entries];
    const evictedEntries: string[] = [];
    const evictedRaw: string[] = [];

    while ([...remaining, encoded].join(ENTRY_DELIMITER).length > limit && remaining.length > 0) {
      const evicted = remaining.shift()!;
      evictedRaw.push(evicted);
      evictedEntries.push(this.stripMetadata(evicted));
    }

    remaining.push(encoded);
    return {
      success: true,
      message: `Memory updated. Rotated ${evictedEntries.length} older ${evictedEntries.length === 1 ? "entry" : "entries"} to stay within the limit.`,
      nextEntries: remaining,
      evicted_entries: evictedEntries,
      evicted_count: evictedEntries.length,
      evictedRaw,
    };
  }

  private memoryFullError(target: "memory" | "user" | "failure", rawEntries: string[], contentLength: number): MemoryResult {
    const current = rawEntries.join(ENTRY_DELIMITER).length;
    const limit = this.charLimit(target);
    const entries = rawEntries.map((raw) => this.decodeEntry(raw).text);
    return {
      success: false,
      error: `Memory at ${current}/${limit} chars. Adding this entry (${contentLength} chars) would exceed the limit. Replace or remove existing entries first (see the entries list below), then retry this add — all in this turn.`,
      error_code: "cap_exceeded",
      target,
      usage: `${current}/${limit} chars`,
      entry_count: entries.length,
      entries,
    };
  }

  async applyMutationPlan(
    target: "memory" | "user" | "failure",
    operations: MemoryMutationOperation[],
    options: { requireShrink?: boolean; signal?: AbortSignal } = {},
  ): Promise<MemoryResult> {
    return this.runTargetMutation(target, (originalEntries) => {
      if (operations.length === 0) {
        return { success: false, error: "Memory mutation plan requires at least one operation." };
      }

      let plannedEntries = [...originalEntries];
      const today = new Date().toISOString().split("T")[0];

      for (const operation of operations) {
        if (operation.action === "add") {
          const content = operation.content?.trim() ?? "";
          if (!content) return { success: false, error: "Memory mutation add requires content." };
          const normalizedContent = target === "failure" && operation.category
            ? this.buildFailureMemoryText(content, {
                category: operation.category,
                failureReason: operation.failureReason,
                project: operation.project,
              })
            : content;
          const scanError = scanContent(normalizedContent);
          if (scanError) return { success: false, error: scanError };
          const delimiterError = this.delimiterError(normalizedContent);
          if (delimiterError) return { success: false, error: delimiterError };
          const normalizedProject = operation.project?.trim() || null;
          if (plannedEntries.some((entry) => {
            const decoded = this.decodeEntry(entry);
            return decoded.text === normalizedContent
              && (target !== "failure" || decoded.project === normalizedProject);
          })) {
            return { success: false, error: "Memory mutation plan would add a duplicate entry." };
          }
          plannedEntries.push(this.encodeEntry(normalizedContent, today, today, operation.project));
          continue;
        }

        const oldText = normalizeMemoryLookupText(operation.oldText ?? "");
        if (!oldText) return { success: false, error: `Memory mutation ${operation.action} requires old_text.` };
        const matches = plannedEntries.filter((entry) => this.stripMetadata(entry).includes(oldText));
        if (matches.length === 0) return { success: false, error: `No entry matched '${oldText}'.` };
        if (matches.length > 1 && !this.areDistinctScopedFailureCopies(target, matches)) {
          return { success: false, error: `Multiple entries matched '${oldText}'. Be more specific.` };
        }

        if (operation.action === "remove") {
          const matchedEntries = new Set(matches);
          plannedEntries = plannedEntries.filter((entry) => !matchedEntries.has(entry));
          continue;
        }

        const content = operation.content?.trim() ?? "";
        if (!content) return { success: false, error: "Memory mutation replace requires content." };
        const scanError = scanContent(content);
        if (scanError) return { success: false, error: scanError };
        const delimiterError = this.delimiterError(content);
        if (delimiterError) return { success: false, error: delimiterError };
        const replacementError = this.validateWholeEntryReplacement(matches, oldText, content);
        if (replacementError) return { success: false, error: replacementError };
        if (this.replacementWouldDuplicate(target, plannedEntries, matches, content)) {
          return { success: false, error: "Replacement would create a duplicate entry." };
        }
        const replacements = new Map(matches.map((entry) => {
          const decoded = this.decodeEntry(entry);
          return [entry, this.encodeEntry(content, decoded.created, today, decoded.project ?? undefined)];
        }));
        plannedEntries = plannedEntries.map((entry) => replacements.get(entry) ?? entry);
      }

      const originalTotal = originalEntries.join(ENTRY_DELIMITER).length;
      const plannedTotal = plannedEntries.join(ENTRY_DELIMITER).length;
      if (this.capEnforced && plannedTotal > this.charLimit(target)) {
        return {
          success: false,
          error: `Memory mutation plan would put memory at ${plannedTotal}/${this.charLimit(target)} chars.`,
          error_code: "cap_exceeded",
        };
      }
      if (options.requireShrink && plannedTotal >= originalTotal) {
        return {
          success: false,
          error: `Memory mutation plan did not shrink the target (${originalTotal} -> ${plannedTotal} chars).`,
        };
      }

      return {
        success: true,
        message: `Applied ${operations.length} memory operations atomically.`,
        nextEntries: plannedEntries,
      };
    }, options.signal);
  }

  async replace(target: "memory" | "user" | "failure", oldText: string, newContent: string, signal?: AbortSignal): Promise<MemoryResult> {
    return this.runTargetMutation(
      target,
      (entries) => this.planReplace(target, entries, oldText, newContent),
      signal,
    );
  }

  private planReplace(
    target: "memory" | "user" | "failure",
    entries: string[],
    oldText: string,
    newContent: string,
  ): PlannedMutation {
    oldText = normalizeMemoryLookupText(oldText);
    newContent = newContent.trim();
    if (!oldText) return { success: false, error: "old_text cannot be empty." };
    if (!newContent) return { success: false, error: "new_content cannot be empty. Use 'remove' to delete entries." };

    const scanError = scanContent(newContent);
    if (scanError) return { success: false, error: scanError };
    const delimiterError = this.delimiterError(newContent);
    if (delimiterError) return { success: false, error: delimiterError };

    // Match against stripped text (entries may have metadata comments)
    const matches = entries.filter((e) => this.stripMetadata(e).includes(oldText));

    if (matches.length === 0) return { success: false, error: `No entry matched '${oldText}'.` };
    if (matches.length > 1 && !this.areDistinctScopedFailureCopies(target, matches)) {
      return {
        success: false,
        error: `Multiple entries matched '${oldText}'. Be more specific.`,
        matches: matches.map((e) => this.stripMetadata(e).slice(0, 80) + (e.length > 80 ? "..." : "")),
      };
    }

    const replacementError = this.validateWholeEntryReplacement(matches, oldText, newContent);
    if (replacementError) return { success: false, error: replacementError };
    if (this.replacementWouldDuplicate(target, entries, matches, newContent)) {
      return { success: false, error: "Replacement would create a duplicate entry." };
    }
    const today = new Date().toISOString().split("T")[0];
    const replacements = new Map(matches.map((entry) => {
      const decoded = this.decodeEntry(entry);
      return [entry, this.encodeEntry(newContent, decoded.created, today, decoded.project ?? undefined)];
    }));
    const testEntries = entries.map((entry) => replacements.get(entry) ?? entry);

    const newTotal = testEntries.join(ENTRY_DELIMITER).length;

    if (this.capEnforced && newTotal > this.charLimit(target)) {
      return {
        success: false,
        error: `Replacement would put memory at ${newTotal}/${this.charLimit(target)} chars. Shorten or remove other entries first.`,
        error_code: "cap_exceeded",
      };
    }

    return { success: true, message: "Entry replaced.", nextEntries: testEntries };
  }

  async patch(
    target: "memory" | "user" | "project" | "failure",
    oldText: string,
    newText: string,
    signal?: AbortSignal,
  ): Promise<MemoryResult> {
    if (!oldText.trim()) return { success: false, error: "old_text cannot be empty." };
    const storageTarget = target === "project" ? "memory" : target;
    let fragment = oldText;
    let originalIdentity: string | undefined;

    return this.runTargetMutation(storageTarget, (entries) => {
      const findMatches = () => entries.filter(entry => this.stripMetadata(entry).includes(fragment));
      let matches = findMatches();
      if (!matches.length && originalIdentity === undefined) {
        const stripped = stripPatchSearchPrefix(oldText, target);
        if (stripped !== oldText && stripped.trim()) {
          fragment = stripped;
          matches = findMatches();
        }
      }

      // A replacement can still contain the lookup text. Never replay it on a changed body.
      if (originalIdentity !== undefined &&
          (matches.length !== 1 || this.entryIdentity(matches[0]) !== originalIdentity)) {
        return { success: false, error: "The matched entry changed. Read it again before patching.", error_code: "write_conflict" };
      }
      if (!matches.length) return { success: false, error: `No entry matched '${oldText}'.` };
      if (matches.length > 1) return { success: false, error: `Multiple entries matched '${fragment}'. Be more specific.` };

      originalIdentity = this.entryIdentity(matches[0]);
      return this.planPatch(storageTarget, entries, matches[0], fragment, newText);
    }, signal);
  }

  private planPatch(
    target: "memory" | "user" | "failure",
    entries: string[],
    entry: string,
    fragment: string,
    replacement: string,
  ): PlannedMutation {
    const { text, created, project } = this.decodeEntry(entry);
    const start = text.indexOf(fragment);
    if (text.indexOf(fragment, start + 1) !== -1) {
      return { success: false, error: "old_text occurs more than once in the matched entry. Be more specific." };
    }

    const head = text.slice(0, start);
    const tail = text.slice(start + fragment.length);
    const collapse = !replacement && head.endsWith(" ") && tail.startsWith(" ");
    const patched = head + replacement + (collapse ? tail.slice(1) : tail);
    if (!patched.trim()) return { success: false, error: "Patch would empty the entry. Use memory_remove instead." };
    const scanError = scanContent(patched);
    if (scanError) return { success: false, error: scanError };
    // Include both boundaries: a standalone first or last line is also reserved.
    const delimiterError = this.delimiterError(`\n${patched.trim().replace(/\r\n?/g, "\n")}\n`);
    if (delimiterError) return { success: false, error: delimiterError };

    const today = new Date().toISOString().split("T")[0];
    const encoded = this.encodeEntry(patched, created, today, project ?? undefined);
    const body = this.stripMetadata(encoded);
    if (body === text) return { success: true, message: "Entry unchanged." };
    if (this.replacementWouldDuplicate(target, entries, [entry], body)) {
      return { success: false, error: "Patch would create a duplicate entry." };
    }
    const nextEntries = entries.map(candidate => candidate === entry ? encoded : candidate);
    const total = nextEntries.join(ENTRY_DELIMITER).length;
    if (this.capEnforced && total > this.charLimit(target)) {
      return {
        success: false,
        error: `Patch would put memory at ${total}/${this.charLimit(target)} chars. Shorten or remove other entries first.`,
        error_code: "cap_exceeded",
      };
    }
    return { success: true, message: "Entry patched.", nextEntries };
  }

  async remove(target: "memory" | "user" | "failure", oldText: string, signal?: AbortSignal): Promise<MemoryResult> {
    return this.runTargetMutation(
      target,
      (entries) => this.planRemove(target, entries, oldText),
      signal,
    );
  }

  private planRemove(
    target: "memory" | "user" | "failure",
    entries: string[],
    oldText: string,
  ): PlannedMutation {
    oldText = normalizeMemoryLookupText(oldText);
    if (!oldText) return { success: false, error: "old_text cannot be empty." };

    const matches = entries.filter((e) => this.stripMetadata(e).includes(oldText));

    if (matches.length === 0) return { success: false, error: `No entry matched '${oldText}'.` };
    if (matches.length > 1 && !this.areDistinctScopedFailureCopies(target, matches)) {
      return {
        success: false,
        error: `Multiple entries matched '${oldText}'. Be more specific.`,
        matches: matches.map((e) => this.stripMetadata(e).slice(0, 80) + (this.stripMetadata(e).length > 80 ? "..." : "")),
      };
    }

    const matchedEntries = new Set(matches);
    return {
      success: true,
      message: "Entry removed.",
      nextEntries: entries.filter((entry) => !matchedEntries.has(entry)),
    };
  }

  // ─── System prompt injection (frozen snapshot) ───

  formatForSystemPrompt(): string {
    const parts: string[] = [];
    if (this.snapshot.memory) parts.push(fenceMemoryContext(this.snapshot.memory));
    if (this.snapshot.user) parts.push(fenceMemoryContext(this.snapshot.user));

    // Add recent failure memories
    if (this.config.failureInjectionEnabled !== false) {
      const maxAgeDays = this.config.failureInjectionMaxAgeDays ?? DEFAULT_FAILURE_INJECTION_MAX_AGE_DAYS;
      const maxFailures = this.config.failureInjectionMaxEntries ?? DEFAULT_FAILURE_INJECTION_MAX_ENTRIES;
      const recentFailures = this.getFailureEntries(maxAgeDays);
      if (recentFailures.length > 0) {
        const failures = maxFailures > 0 ? recentFailures.slice(-maxFailures).reverse() : [];
        if (failures.length > 0) {
          const failureBlock = this.renderFailureBlock(failures);
          parts.push(fenceMemoryContext(failureBlock));
        }
      }
    }

    return parts.join("\n\n");
  }

  /**
   * Render a project-specific memory block for system prompt injection.
   * Uses only the memory entries (no user split) with a project-labelled header.
   */
  formatProjectBlock(projectName: string): string {
    const block = this.renderProjectBlock(projectName, this.memoryEntries);
    return block ? fenceMemoryContext(block) : "";
  }

  /**
   * Failure entries without an age filter, metadata stripped.
   * Used by consolidation and lookup, which consider the whole failure store.
   */
  getAllFailureEntries(): string[] {
    return this.failureEntries.map((e) => this.stripMetadata(e));
  }

  /**
   * Review-scoped failure entries from the in-memory cache: global entries plus
   * entries scoped to the given project, metadata stripped and content-scanned.
   * A null project selects global entries only.
   */
  getFailureEntriesForProject(project: string | null): string[] {
    return this.decodeReviewFailureEntries(this.failureEntries, project);
  }

  /**
   * Read review-scoped failure entries from disk without assigning cached
   * entries, fingerprints, or any other store state, so the frozen system-prompt
   * snapshot stays unchanged. A null project selects global entries only.
   */
  async readFailureEntriesForProject(project: string | null): Promise<string[]> {
    const storagePath = await canonicalMarkdownIdentity(this.pathFor("failure"));
    const state = await this.readFileState(storagePath);
    return this.decodeReviewFailureEntries(state.entries, project);
  }

  private decodeReviewFailureEntries(rawEntries: string[], project: string | null): string[] {
    return rawEntries
      .map((entry) => this.decodeEntry(entry))
      .filter((entry) => entry.project === null || (project !== null && entry.project === project))
      .map((entry) => entry.text)
      .filter((text) => scanContent(text) === null);
  }

  getMemoryEntries(): string[] {
    return this.memoryEntries.map((e) => this.stripMetadata(e));
  }

  getUserEntries(): string[] {
    return this.userEntries.map((e) => this.stripMetadata(e));
  }

  /** Raw Markdown entries, including metadata, for exact SQLite reconciliation. */
  getRawEntriesForSync(target: "memory" | "user" | "failure"): string[] {
    return [...this.entriesFor(target)];
  }

  // ─── Internal helpers ───

  /**
   * Encode metadata (created, lastReferenced) as an HTML comment appended to entry text.
   * The comment is invisible in markdown and transparent to the § delimiter.
   */
  private encodeEntry(text: string, created: string, lastReferenced: string, project?: string): string {
    const projectMetadata = project?.trim()
      ? `, project64=${Buffer.from(project.trim(), "utf-8").toString("base64url")}`
      : "";
    return `${text} <!-- created=${created}, last=${lastReferenced}${projectMetadata} -->`;
  }

  /**
   * Decode entry text, extracting metadata if present.
   * Falls back to today's date for legacy entries without metadata.
   */
  private decodeEntry(raw: string): { text: string; created: string; lastReferenced: string; project: string | null } {
    return decodeMemoryEntry(raw);
  }

  /** Strip metadata comment from entry text for display. */
  private stripMetadata(text: string): string {
    return this.decodeEntry(text).text;
  }

  /**
   * A manual replacement swaps an entire entry. Keep that contract safe for
   * individual mutations and atomic plans by refusing a fragment that omits
   * sibling facts from a multi-fact entry: sibling lines, or sibling sentences
   * when the whole entry is one line. Automatic consolidation is exempt: it
   * replaces exact full presented entries under a mandatory net shrink.
   */
  private validateWholeEntryReplacement(entries: string[], oldText: string, newContent: string): string | undefined {
    for (const entry of entries) {
      const entryLines = this.stripMetadata(entry).split("\n").map((line) => line.trim()).filter(Boolean);
      const units = entryLines.length === 1 ? splitSentences(entryLines[0]) : entryLines;
      if (units.length <= 1) continue;
      const unitName = entryLines.length === 1 ? "sentences" : "lines";
      const missingUnits = units.filter(
        (unit) => !unit.includes(oldText) && !newContent.includes(unit),
      );
      if (missingUnits.length > 0) {
        const originalBody = this.stripMetadata(entry);
        return (
          `Refusing replace: the matched entry has ${units.length} ${unitName}, but 'content' ` +
          `does not include ${missingUnits.length} of them: ${JSON.stringify(missingUnits)}. ` +
          `replace() swaps the WHOLE entry, so 'content' must contain everything you want to ` +
          `keep from it (not just the changed part), or split the entry into separate ` +
          `single-fact entries first.\n\nOriginal entry (copy this verbatim into content, then edit):\n"""\n${originalBody}\n"""\n` +
          `For a lossy rewrite/compression, use memory_remove(old_text) + memory_add(content) instead.`
        );
      }
    }
    return undefined;
  }

  private replacementWouldDuplicate(
    target: "memory" | "user" | "failure",
    entries: string[],
    matches: string[],
    content: string,
  ): boolean {
    const replacedEntries = new Set(matches);
    const replacedProjects = new Set(matches.map((entry) => this.decodeEntry(entry).project));
    return entries.some((entry) => {
      if (replacedEntries.has(entry)) return false;
      const decoded = this.decodeEntry(entry);
      return decoded.text === content
        && (target !== "failure" || replacedProjects.has(decoded.project));
    });
  }

  private areDistinctScopedFailureCopies(
    target: "memory" | "user" | "failure",
    entries: string[],
  ): boolean {
    if (target !== "failure") return false;
    const visibleTexts = new Set(entries.map((entry) => this.stripMetadata(entry)));
    const scopes = new Set(entries.map((entry) => this.decodeEntry(entry).project));
    return visibleTexts.size === 1 && scopes.size === entries.length;
  }

  private delimiterError(content: string): string | undefined {
    return content.includes(ENTRY_DELIMITER)
      ? "Content cannot contain the entry delimiter (\\n§\\n)."
      : undefined;
  }

  private buildFailureMemoryText(content: string, options: {
    category: MemoryCategory;
    failureReason?: string;
    toolState?: string;
    correctedTo?: string;
    project?: string;
  }): string {
    const trimmedContent = content.trim();
    const categoryTag = "[" + options.category + "]";
    const parts = [categoryTag + " " + trimmedContent];
    if (options.failureReason) parts.push("Failed: " + options.failureReason);
    if (options.toolState) parts.push("Tool state: " + options.toolState);
    if (options.correctedTo) parts.push("Corrected to: " + options.correctedTo);
    return parts.join(" — ");
  }

  private successResponse(target: "memory" | "user" | "failure", message?: string): MemoryResult {
    const entries = this.entriesFor(target);
    const current = this.charCount(target);
    const limit = this.charLimit(target);

    const resp: MemoryResult = {
      success: true,
      target,
      usage: this.usageLabel(current, limit),
      entry_count: entries.length,
    };
    if (message) resp.message = message;
    return resp;
  }

  /**
   * Capacity label shared by tool results and rendered block headers.
   * policy-only mode does not enforce the cap (#218 / #221), so a percentage
   * would name a ceiling that is intentionally not applied; report the count
   * alone. Single source so the report and the gates cannot drift apart.
   */
  private usageLabel(current: number, limit: number): string {
    if (!this.capEnforced) return `${current} chars`;
    const pct = limit > 0 ? Math.min(100, Math.floor((current / limit) * 100)) : 0;
    return `${pct}% — ${current}/${limit} chars`;
  }

  private renderBlock(target: "memory" | "user", entries: string[]): string {
    if (!entries.length) return "";
    const limit = this.charLimit(target);
    const content = entries.join(ENTRY_DELIMITER);
    const current = content.length;
    const usage = this.usageLabel(current, limit);

    const header = target === "user"
      ? `USER PROFILE (who the user is) [${usage}]`
      : `MEMORY (your personal notes) [${usage}]`;

    const separator = "═".repeat(46);
    return `${separator}\n${header}\n${separator}\n${content}`;
  }

  private renderProjectBlock(projectName: string, entries: string[]): string {
    if (!entries.length) return "";
    const limit = this.config.memoryCharLimit;
    const content = entries.join(ENTRY_DELIMITER);
    const current = content.length;
    const usage = this.usageLabel(current, limit);

    const header = `PROJECT MEMORY: ${projectName} [${usage}]`;
    const separator = "═".repeat(46);
    return `${separator}\n${header}\n${separator}\n${content}`;
  }

  private renderFailureBlock(entries: string[]): string {
    if (!entries.length) return "";
    const header = "RECENT FAILURES & LESSONS (learn from these):";
    const bulletList = entries.map((e) => "• " + e).join("\n");
    return `${header}\n${bulletList}`;
  }

  private fingerprint(content: Buffer | string): string {
    return createHash("sha256").update(content).digest("hex");
  }

  private async readFileState(filePath: string): Promise<{ entries: string[]; fingerprint: string; size: number }> {
    try {
      const raw = await fs.readFile(filePath);
      const content = raw.toString("utf-8");
      const entries = content.trim()
        ? content.split(ENTRY_DELIMITER).map((entry) => entry.trim()).filter(Boolean)
        : [];
      return { entries, fingerprint: this.fingerprint(raw), size: raw.byteLength };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { entries: [], fingerprint: "missing", size: 0 };
      }
      throw error;
    }
  }

  private async syncTargetFromDiskIfChanged(target: "memory" | "user" | "failure"): Promise<void> {
    const filePath = await this.resolveStoragePath(target);
    const state = await this.readFileState(filePath);
    if (this.fileFingerprints[filePath] === state.fingerprint) return;

    this.setEntries(target, [...new Set(state.entries)]);
    this.fileFingerprints[filePath] = state.fingerprint;
  }

  private entryIdentity(raw: string): string {
    return memoryEntryIdentity(raw);
  }

  /**
   * Ledger view for this store, re-read when the file changed under us so a
   * removal recorded by one session cannot outlive a re-add from another.
   */
  private async loadLedgerState(): Promise<MemoryLedgerState> {
    const stamp = await this.ledgerStamp();
    if (!this.ledgerState || this.ledgerStampValue !== stamp) {
      try {
        this.ledgerState = await readMemoryLedger(this.memoryDir);
      } catch {
        this.ledgerState = {
          acknowledged: new Set(),
          removed: new Set(),
          evicted: new Set(),
          key: null,
          keyStatus: "unreadable",
          maxAt: 0,
          staleIds: new Set(),
          staleGlobal: true,
        };
      }
      this.ledgerStampValue = stamp;
    }
    return this.ledgerState;
  }

  private async ledgerStamp(): Promise<string> {
    const parts: string[] = [];
    for (const name of [MEMORY_LEDGER_FILE, MEMORY_LEDGER_STALE_FILE]) {
      try {
        const state = await fs.stat(path.join(this.memoryDir, name));
        parts.push(`${state.size}:${state.mtimeMs}`);
      } catch {
        parts.push("missing");
      }
    }
    return parts.join("|");
  }

  /**
   * Queue what this mutation deliberately added and removed. The append runs
   * after the mutation lock is released, so the ledger never lengthens the
   * critical section other writers contend for.
   */
  private recordLedgerMutation(
    target: "memory" | "user" | "failure",
    check: PublicationCheck,
    buffer: PendingLedgerEntry[],
  ): void {
    const beforeIdentities = new Set(check.before.map((entry) => this.entryIdentity(entry)));
    const afterIdentities = new Set(check.after.map((entry) => this.entryIdentity(entry)));
    for (const entry of check.after) {
      if (!beforeIdentities.has(this.entryIdentity(entry))) {
        buffer.push({ target, op: "ack", raw: entry });
      }
    }
    for (const entry of check.before) {
      const identity = this.entryIdentity(entry);
      if (afterIdentities.has(identity)) continue;
      // An eviction is the tool trimming for capacity, not a decision to drop the
      // entry, so it must not cost the recovery copy its absent-entry preference.
      const op: "remove" | "evict" = check.evictions?.has(identity) ? "evict" : "remove";
      buffer.push({ target, op, raw: entry });
    }
  }

  /**
   * Best effort: a ledger failure never changes the tool result. A key that exists
   * but cannot be used is the exception worth a warning, because it disables
   * classification until someone fixes it.
   */
  private async flushLedgerMutation(buffer: PendingLedgerEntry[]): Promise<string | undefined> {
    if (buffer.length === 0) return undefined;
    try {
      return await this.appendLedgerBuffer(buffer);
    } catch {
      // Total by contract: a ledger failure never changes the tool result, and a
      // throw here would turn a landed write into a failed one.
      this.ledgerState = null;
      this.ledgerStampValue = undefined;
      return "Entry ledger append failed; this write was not recorded.";
    }
  }

  private async appendLedgerBuffer(buffer: PendingLedgerEntry[]): Promise<string | undefined> {
    const pending = buffer.splice(0, buffer.length);
    try {
      const key = await ensureMemoryLedgerKey(this.memoryDir);
      // Stamp from a forced read, not the cache: a cached view can be another
      // process's, and a later record must never lose to an earlier one.
      const current = await readMemoryLedger(this.memoryDir);
      let at = Math.max(Date.now(), current.maxAt + 1);
      const records = pending.map((entry) => memoryLedgerRecord(key, entry.target, entry.op, entry.raw, at++));
      await appendMemoryLedger(this.memoryDir, records);
      // The reload already includes these lines and resolves them against every
      // other writer by time, so replaying our own ops here would overwrite a
      // newer ack with an older remove.
      await this.loadLedgerState();
      return undefined;
    } catch (error) {
      this.ledgerState = null;
      this.ledgerStampValue = undefined;
      if (error instanceof MemoryLedgerKeyError) return `Entry ledger unavailable: ${error.message}`;
      if (error instanceof MemoryLedgerRotationError) return "Entry ledger rotation failed; this write was not recorded.";
      if (error instanceof MemoryLedgerAppendError) return error.message;
      return "Entry ledger append failed; this write was not recorded.";
    }
  }

  /** Ledger view for retention: the removed ids and the key that produced them. */
  private async ledgerRemovals(): Promise<{ removed: Set<string>; key: Buffer | null; stale: boolean }> {
    const state = await this.loadLedgerState();
    return { removed: state.removed, key: state.key, stale: state.staleGlobal };
  }

  private publishedChangesSurvive(before: string[], after: string[], current: string[]): boolean {
    const original = new Set(before);
    const planned = new Set(after);
    const added = after.filter((entry) => !original.has(entry));
    const removed = before.filter((entry) => !planned.has(entry));
    if (added.length === 0 && removed.length === 0) return true;

    const currentKeys = new Set(current.map((entry) => this.entryIdentity(entry)));
    if (!added.every((entry) => currentKeys.has(this.entryIdentity(entry)))) return false;
    const addedKeys = new Set(added.map((entry) => this.entryIdentity(entry)));
    return removed.every((entry) => {
      const identity = this.entryIdentity(entry);
      return !currentKeys.has(identity) || addedKeys.has(identity);
    });
  }

  private verifyPublication(
    target: "memory" | "user" | "failure",
    result: MemoryResult,
    state: { entries: string[]; fingerprint: string },
    check: PublicationCheck,
  ): MemoryResult {
    if (state.fingerprint !== check.publishedFingerprint &&
        (check.exactFingerprint || !this.publishedChangesSurvive(check.before, check.after, state.entries))) {
      throw new ExternalMemoryWriteConflict();
    }
    if (check.exactFingerprint || !this.capEnforced) return result;
    const current = state.entries.join(ENTRY_DELIMITER).length;
    const limit = this.charLimit(target);
    if (current <= limit) return result;
    return {
      success: false,
      error: `Memory is at ${current}/${limit} chars after an external change; this update was not acknowledged.`,
      error_code: "cap_exceeded",
    };
  }

  /**
   * Reload target state from disk (source of truth), verify a successful
   * publish against that same read, refresh success metadata, and notify the
   * mutation observer once with the verified entries.
   */
  private async finalizeTargetMutation(
    target: "memory" | "user" | "failure",
    storagePath: string,
    result: MemoryResult,
    verification: PublicationCheck | undefined,
    buffer: PendingLedgerEntry[],
  ): Promise<MemoryResult> {
    const state = await this.readFileState(storagePath);
    const verified = result.success && verification
      ? this.verifyPublication(target, result, state, verification)
      : result;
    if (verified.success && verification) {
      this.recordLedgerMutation(target, verification, buffer);
    }
    this.setEntries(target, [...new Set(state.entries)]);
    this.fileFingerprints[storagePath] = state.fingerprint;
    const finalized = verified.success
      ? { ...verified, ...this.successResponse(target, verified.message) }
      : verified;
    if (!this.mutationObserver) return finalized;

    const warning = await this.mutationObserver(target, [...state.entries]);
    if (!warning || !finalized.success) return finalized;

    const warnings = [...(finalized.warnings ?? []), warning];
    return {
      ...finalized,
      message: finalized.message ? `${finalized.message} Warning: ${warning}` : warning,
      warning,
      warnings,
    };
  }

  private async runTargetMutation(
    target: "memory" | "user" | "failure",
    plan: (entries: string[]) => PlannedMutation,
    signal?: AbortSignal,
  ): Promise<MemoryResult> {
    const storagePath = await this.resolveStoragePath(target);
    const buffer = this.ledgerBuffer();
    try {
      const result = await this.mutateUnderLock(target, storagePath, plan, signal, buffer);
      return this.withWarning(result, await this.flushLedgerMutation(buffer));
    } catch (error) {
      // The flush is total by contract, so this cannot mask the mutation's error.
      await this.flushLedgerMutation(buffer);
      throw error;
    }
  }

  private withWarning(result: MemoryResult, warning: string | undefined): MemoryResult {
    if (!warning || !result.success) return result;
    return {
      ...result,
      message: result.message ? `${result.message} Warning: ${warning}` : warning,
      warning,
      warnings: [...(result.warnings ?? []), warning],
    };
  }

  private async mutateUnderLock(
    target: "memory" | "user" | "failure",
    storagePath: string,
    plan: (entries: string[]) => PlannedMutation,
    signal: AbortSignal | undefined,
    buffer: PendingLedgerEntry[],
  ): Promise<MemoryResult> {
    return withMarkdownMutationLock(storagePath, async () => {
      for (let attempt = 0; ; attempt++) {
        if (signal?.aborted) {
          return { success: false, error: "Memory mutation cancelled.", error_code: "cancelled" };
        }
        try {
          await this.syncTargetFromDiskIfChanged(target);
          const before = [...this.entriesFor(target)];
          const expectedFingerprint = this.fileFingerprints[storagePath] ?? "missing";
          const { nextEntries, evictedRaw, ...result } = plan(before);
          if (!nextEntries) {
            if (result.success) {
              return await this.finalizeTargetMutation(target, storagePath, result, {
                before,
                after: before,
                publishedFingerprint: expectedFingerprint,
                exactFingerprint: true,
              }, buffer);
            }
            return await this.finalizeTargetMutation(target, storagePath, result, undefined, buffer);
          }

          const pin: AttemptPin = {
            before,
            entries: nextEntries,
            expectedFingerprint,
          };
          this.attemptPins[target] = pin;
          this.setEntries(target, [...nextEntries]);
          await this.saveToDisk(target);
          const publishedFingerprint = pin.publishedFingerprint;
          const finalized = await this.finalizeTargetMutation(target, storagePath, result, {
            before,
            after: nextEntries,
            evictions: new Set((evictedRaw ?? []).map((entry) => this.entryIdentity(entry))),
            publishedFingerprint,
          }, buffer);

          if (finalized.success) {
            if (this.capEnforced) {
              // Legacy: a successful write under an enforced cap re-opens the
              // "consolidate manually first" window for the next refusal.
              this.clearOverflow(target);
            } else if (this.overflowSweepEnabled()) {
              await this.settleOverflowEpisode(target);
            }
          }
          return finalized;
        } catch (error) {
          delete this.fileFingerprints[storagePath];
          if (error instanceof ExternalMemoryWriteConflict) {
            if (signal?.aborted) {
              return await this.finalizeTargetMutation(target, storagePath, {
                success: false,
                error: "Memory mutation cancelled.",
                error_code: "cancelled",
              }, undefined, buffer);
            }
            if (attempt >= MAX_EXTERNAL_WRITE_RETRIES) {
              return await this.finalizeTargetMutation(target, storagePath, {
                success: false,
                error: "Memory file changed repeatedly during this update. No external changes were overwritten. If you edited the file manually, re-run the memory tool or /memory-sync-markdown after the file is stable.",
                error_code: "write_conflict",
              }, undefined, buffer);
            }
            continue;
          }
          const state = await this.readFileState(storagePath);
          this.setEntries(target, [...new Set(state.entries)]);
          this.fileFingerprints[storagePath] = state.fingerprint;
          throw error;
        } finally {
          delete this.attemptPins[target];
        }
      }
    });
  }

  /**
   * Atomic write: temp file + fs.rename().
   * Creates temp files in the same directory as the target to avoid
   * cross-device rename errors (EXDEV) when os.tmpdir() is on a different
   * drive than the memory directory (common on Windows).
   */
  private async saveToDisk(target: "memory" | "user" | "failure"): Promise<void> {
    const filePath = await this.resolveStoragePath(target);
    const pin = this.attemptPins[target];
    const entries = pin ? pin.entries : this.entriesFor(target);
    const content = entries.length ? entries.join(ENTRY_DELIMITER) : "";
    const expectedFingerprint = pin ? pin.expectedFingerprint : (this.fileFingerprints[filePath] ?? "missing");

    // Use the memory directory for temp files so rename stays on the same device
    const tmpDir = await fs.mkdtemp(path.join(path.dirname(filePath), ".tmp-"));
    const tmpPath = path.join(tmpDir, "write.tmp");

    try {
      await fs.writeFile(tmpPath, content, "utf-8");
      const currentState = await this.readFileState(filePath);
      if (currentState.fingerprint !== expectedFingerprint) {
        throw new ExternalMemoryWriteConflict();
      }
      await this.pruneRecoveryFiles(filePath, currentState.size, currentState.entries, false, target);

      if (expectedFingerprint === "missing") {
        try {
          await fs.link(tmpPath, filePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new ExternalMemoryWriteConflict();
          }
          throw error;
        }
      } else if (await this.shouldReuseRecoverySnapshot(filePath)) {
        try {
          await fs.rename(tmpPath, filePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new ExternalMemoryWriteConflict();
          }
          throw error;
        }
      } else {
        const recoveryPath = this.recoveryPathFor(filePath);
        const publishedIdentity = await this.fileIdentity(tmpPath);
        try {
          await fs.rename(filePath, recoveryPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new ExternalMemoryWriteConflict();
          }
          throw error;
        }
        let published = false;
        try {
          const displacedState = await this.readFileState(recoveryPath);
          if (displacedState.fingerprint !== expectedFingerprint) {
            throw new ExternalMemoryWriteConflict();
          }

          await fs.link(tmpPath, filePath);
          published = true;

          const verifiedDisplacedState = await this.readFileState(recoveryPath);
          if (verifiedDisplacedState.fingerprint !== expectedFingerprint) {
            throw new ExternalMemoryWriteConflict();
          }
        } catch (error) {
          let rollbackError: unknown;
          if (published) {
            try {
              await this.preserveConflictFile(tmpPath, filePath, "local");
            } catch {
            }
            try {
              await this.rollbackPublishedFile(recoveryPath, filePath, publishedIdentity);
            } catch (restorePublishedError) {
              rollbackError = restorePublishedError;
            }
          } else {
            try {
              await this.restoreDisplacedFile(recoveryPath, filePath);
            } catch (restoreError) {
              rollbackError = restoreError;
            }
          }
          if (rollbackError) throw rollbackError;
          if ((error as NodeJS.ErrnoException).code === "EEXIST"
            || error instanceof ExternalMemoryWriteConflict) {
            throw new ExternalMemoryWriteConflict();
          }
          throw error;
        }
      }

      try { await this.unlinkPublishedTempLink(tmpPath); } catch { /* ignore */ }

      // Re-read after publish. An external truncate/cp can land between the
      // link/rename and returning success; treat that as a write conflict so
      // the caller retries against disk truth instead of reporting phantom state.
      const publishedFingerprint = this.fingerprint(content);
      if (pin) pin.publishedFingerprint = publishedFingerprint;
      this.fileFingerprints[filePath] = publishedFingerprint;
      const publishedState = await this.readFileState(filePath);
      if (publishedState.fingerprint !== publishedFingerprint &&
          (!pin || !this.publishedChangesSurvive(pin.before, pin.entries, publishedState.entries))) {
        this.setEntries(target, [...new Set(publishedState.entries)]);
        this.fileFingerprints[filePath] = publishedState.fingerprint;
        throw new ExternalMemoryWriteConflict();
      }
      // Enforce the cap again after publishing the displaced snapshot. An
      // individual source file can be larger than the entire recovery budget.
      await this.pruneRecoveryFiles(filePath, 0, publishedState.entries, false, target);
    } catch (err) {
      try { await fs.unlink(tmpPath); } catch { /* ignore */ }
      throw err;
    } finally {
      try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  private async restoreDisplacedFile(displacedPath: string, filePath: string): Promise<void> {
    try {
      await fs.link(displacedPath, filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  private async fileIdentity(filePath: string): Promise<{ dev: number; ino: number }> {
    const state = await fs.lstat(filePath);
    return { dev: state.dev, ino: state.ino };
  }

  private sameFileIdentity(
    left: { dev: number; ino: number },
    right: { dev: number; ino: number },
  ): boolean {
    return left.dev === right.dev && left.ino === right.ino;
  }

  private async rollbackPublishedFile(
    displacedPath: string,
    filePath: string,
    publishedIdentity: { dev: number; ino: number },
  ): Promise<void> {
    const conflictPath = path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.conflict-local-${Date.now()}-${randomUUID()}`,
    );
    try {
      await fs.rename(filePath, conflictPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.restoreDisplacedFile(displacedPath, filePath);
      return;
    }

    const movedIdentity = await this.fileIdentity(conflictPath);
    if (this.sameFileIdentity(movedIdentity, publishedIdentity)) {
      await this.restoreDisplacedFile(displacedPath, filePath);
      return;
    }

    try {
      await fs.link(conflictPath, filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  private recoveryPathFor(filePath: string): string {
    return path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.recovery-${Date.now()}-${randomUUID()}`,
    );
  }

  private async shouldReuseRecoverySnapshot(filePath: string): Promise<boolean> {
    const directory = path.dirname(filePath);
    const recoveryPattern = recoveryArtifactPattern(path.basename(filePath));
    try {
      const names = await fs.readdir(directory);
      const mtimes = await Promise.all(
        names
          .filter((name) => recoveryPattern.test(name))
          .map(async (name) => {
            try {
              const state = await fs.lstat(path.join(directory, name));
              return state.isFile() ? state.mtimeMs : null;
            } catch {
              return null;
            }
          }),
      );
      let newestMtimeMs: number | null = null;
      for (const mtimeMs of mtimes) {
        if (mtimeMs !== null && (newestMtimeMs === null || mtimeMs > newestMtimeMs)) {
          newestMtimeMs = mtimeMs;
        }
      }
      return newestMtimeMs !== null && Date.now() - newestMtimeMs < RECOVERY_SNAPSHOT_MIN_INTERVAL_MS;
    } catch {
      return false;
    }
  }

  private retiredRecoveryPathFor(filePath: string): string {
    return path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.retired-${Date.now()}-${randomUUID()}`,
    );
  }

  private async unlinkPublishedTempLink(tmpPath: string): Promise<void> {
    await fs.unlink(tmpPath);
  }

  private decodeArtifactEntries(content: string): string[] {
    return decodeArtifactEntries(content, ENTRY_DELIMITER);
  }

  /** An absent entry only counts as unexplained when the ledger has no removal for it. */
  private async artifactHasAbsentEntry(
    artifactPath: string,
    target: "memory" | "user" | "failure",
    liveKeys: Set<string>,
    ledgerRemovals: () => Promise<{ removed: Set<string>; key: Buffer | null; stale: boolean }>,
    strict = false,
  ): Promise<boolean> {
    try {
      const state = await fs.lstat(artifactPath);
      if (!state.isFile() || state.size > RECOVERY_MAX_BYTES) return false;
      const raw = await fs.readFile(artifactPath, "utf-8");
      const entries = this.decodeArtifactEntries(raw);
      const absent = entries.filter((entry) => !liveKeys.has(this.entryIdentity(entry)));
      if (absent.length === 0) return false;
      const { removed, key, stale } = await ledgerRemovals();
      if (!key || stale) return true;
      return absent.some((entry) => !removed.has(memoryEntryId(key, target, entry)));
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return false;
    }
  }

  /** Map a store file to its ledger target; the ledger id includes the target. */
  private async pruneArtifactCandidates(
    candidates: Array<{ path: string; state: { mtimeMs: number; size: number } }>,
    target: "memory" | "user" | "failure",
    liveKeys: Set<string>,
    limits: { maxCount: number; maxBytes: number; ageCutoffMs: number },
    strict = false,
  ): Promise<RecoveryPruneCounts> {
    const counts: RecoveryPruneCounts = { absentEntryArtifactsRetained: 0, absentEntryArtifactsDropped: 0 };
    // The ledger is read only when a candidate reaches a keep-or-unlink decision.
    const ledgerRemovals = () => this.ledgerRemovals();
    const absenceCache = new Map<string, Promise<boolean>>();
    const isAbsent = (item: { path: string }): Promise<boolean> => {
      let pending = absenceCache.get(item.path);
      if (!pending) {
        pending = this.artifactHasAbsentEntry(item.path, target, liveKeys, ledgerRemovals, strict);
        absenceCache.set(item.path, pending);
      }
      return pending;
    };
    const kept: Array<{ path: string; state: { mtimeMs: number; size: number } }> = [];
    let keptBytes = 0;
    for (const item of candidates) {
      const withinAge = item.state.mtimeMs >= limits.ageCutoffMs;
      const withinCount = kept.length < limits.maxCount;
      const withinBytes = keptBytes + item.state.size <= limits.maxBytes;
      if (withinAge && withinCount && withinBytes) {
        kept.push(item);
        keptBytes += item.state.size;
        continue;
      }

      const absent = await isAbsent(item);
      if (withinAge && absent) {
        let swapped = false;
        for (let index = kept.length - 1; index >= 0; index--) {
          const retained = kept[index];
          if (await isAbsent(retained)) continue;
          const nextBytes = keptBytes - retained.state.size + item.state.size;
          if (nextBytes > limits.maxBytes) continue;
          try {
            await fs.unlink(retained.path);
          } catch (error) {
            if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            continue;
          }
          kept.splice(index, 1);
          kept.push(item);
          keptBytes = nextBytes;
          counts.absentEntryArtifactsRetained++;
          swapped = true;
          break;
        }
        if (swapped) continue;
      }

      try {
        await fs.unlink(item.path);
        if (absent) counts.absentEntryArtifactsDropped++;
      } catch (error) {
        if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // Leave the candidate for the next pruning pass.
      }
    }
    return counts;
  }

  private async pruneRecoveryFiles(
    filePath: string,
    upcomingBytes: number,
    liveEntries: string[] | undefined,
    strict: boolean,
    target: "memory" | "user" | "failure",
  ): Promise<RecoveryPruneCounts> {
    const counts: RecoveryPruneCounts = { absentEntryArtifactsRetained: 0, absentEntryArtifactsDropped: 0 };
    const directory = path.dirname(filePath);
    const fileName = path.basename(filePath);
    const recoveryPattern = recoveryArtifactPattern(fileName);
    const retiredPattern = retiredArtifactPattern(fileName);
    const conflictPattern = conflictArtifactPattern(fileName);
    const activeCutoff = Date.now() - RECOVERY_ACTIVE_GRACE_MS;
    try {
      const names = await fs.readdir(directory);
      const recoveryNames = names.filter((name) => recoveryPattern.test(name));
      const recovery = await Promise.all(recoveryNames.map(async (name) => {
        const recoveryPath = path.join(directory, name);
        try {
          const state = await fs.lstat(recoveryPath);
          return state.isFile() ? { path: recoveryPath, state } : null;
        } catch (error) {
          if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return null;
        }
      }));
      const recoveryCandidates = recovery
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort((left, right) => right.state.mtimeMs - left.state.mtimeMs);
      let recoveryCount = 0;
      let recoveryBytes = 0;
      for (const item of recoveryCandidates) {
        const withinGrace = item.state.mtimeMs >= activeCutoff;
        const withinCount = recoveryCount < Math.max(0, RECOVERY_MAX_COUNT - 1);
        // Reserve room for the snapshot this write will publish.
        const recoveryByteLimit = Math.max(0, RECOVERY_MAX_BYTES - upcomingBytes);
        const withinBytes = recoveryBytes + item.state.size <= recoveryByteLimit;
        if ((withinGrace || recoveryCount === 0) && withinCount && withinBytes) {
          recoveryCount++;
          recoveryBytes += item.state.size;
          continue;
        }
        try {
          await this.retireRecoveryFile(item.path, filePath);
        } catch (error) {
          if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }

      const liveKeys = new Set((liveEntries ?? []).map((entry) => this.entryIdentity(entry)));
      const retiredNames = (await fs.readdir(directory)).filter((name) => retiredPattern.test(name));
      const retired = await Promise.all(retiredNames.map(async (name) => {
        const retiredPath = path.join(directory, name);
        try {
          const state = await fs.lstat(retiredPath);
          return state.isFile() ? { path: retiredPath, state } : null;
        } catch (error) {
          if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return null;
        }
      }));
      const maxAgeCutoff = Date.now() - RETIRED_RECOVERY_MAX_AGE_MS;
      const candidates = retired
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort((left, right) => right.state.mtimeMs - left.state.mtimeMs);
      const retiredCounts = await this.pruneArtifactCandidates(candidates, target, liveKeys, {
        maxCount: RETIRED_RECOVERY_MAX_COUNT,
        maxBytes: RETIRED_RECOVERY_MAX_BYTES,
        ageCutoffMs: maxAgeCutoff,
      }, strict);
      counts.absentEntryArtifactsRetained += retiredCounts.absentEntryArtifactsRetained;
      counts.absentEntryArtifactsDropped += retiredCounts.absentEntryArtifactsDropped;

      const conflictNames = (await fs.readdir(directory)).filter((name) => conflictPattern.test(name));
      const conflicts = await Promise.all(conflictNames.map(async (name) => {
        const conflictPath = path.join(directory, name);
        try {
          const state = await fs.lstat(conflictPath);
          return state.isFile() ? { path: conflictPath, state } : null;
        } catch (error) {
          if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return null;
        }
      }));
      const conflictMaxAgeCutoff = Date.now() - CONFLICT_MAX_AGE_MS;
      const conflictCandidates = conflicts
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .sort((left, right) => right.state.mtimeMs - left.state.mtimeMs);
      const conflictCounts = await this.pruneArtifactCandidates(conflictCandidates, target, liveKeys, {
        maxCount: CONFLICT_MAX_COUNT,
        maxBytes: CONFLICT_MAX_BYTES,
        ageCutoffMs: conflictMaxAgeCutoff,
      }, strict);
      counts.absentEntryArtifactsRetained += conflictCounts.absentEntryArtifactsRetained;
      counts.absentEntryArtifactsDropped += conflictCounts.absentEntryArtifactsDropped;
    } catch (error) {
      if (strict) throw error;
    }
    return counts;
  }

  private async retireRecoveryFile(recoveryPath: string, filePath: string): Promise<void> {
    const retiredPath = this.retiredRecoveryPathFor(filePath);
    const snapshotPath = `${retiredPath}.tmp`;
    const snapshot = await fs.readFile(recoveryPath);
    const handle = await fs.open(snapshotPath, "wx", 0o600);
    try {
      await handle.writeFile(snapshot);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(snapshotPath, retiredPath);
    await fs.unlink(recoveryPath);
  }

  private async preserveConflictFile(sourcePath: string, filePath: string, kind: string): Promise<string> {
    const conflictPath = path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.conflict-${kind}-${Date.now()}-${randomUUID()}`,
    );
    await fs.copyFile(sourcePath, conflictPath);
    return conflictPath;
  }
}
