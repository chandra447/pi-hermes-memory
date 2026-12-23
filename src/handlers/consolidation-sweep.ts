/**
 * Automatic policy-only overflow sweeps.
 *
 * One owner per exact store/target requests bounded, tool-free structured
 * proposals and commits at most one validated batch at a time. Other sweeps
 * observe the current owner silently and only compete for takeover after owner
 * loss or release. Progress, retry consumption and pending commits are
 * persisted in SQLite metadata so restart can reconcile intent before asking
 * for more edits.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  CONSOLIDATION_CHUNK_CHARS_MIN,
  DEFAULT_OVERFLOW_GRACE_MS,
  ENTRY_DELIMITER,
} from "../constants.ts";
import type { MemoryConfig } from "../types.ts";
import type { MaintenanceProgress } from "../maintenance.ts";
import { runAbortable } from "../effect/boundary.ts";
import { withTimeSeams, type TimeSeams } from "../effect/clock.ts";
import type { DatabaseManager } from "../store/db.ts";
import {
  MemoryStore,
  type ConsolidationCommitInfo,
  type ConsolidationEditInput,
  type ConsolidationPendingCommit,
  type OverflowSweepResult,
} from "../store/memory-store.ts";
import { withMarkdownMutationLock } from "../store/markdown-mutation-lock.ts";
import { readOverflowEpisodes, updateOverflowEpisodes } from "../store/overflow-episodes.ts";
import {
  consolidationLockContextFor,
  consolidationLockStaleMs,
  tryAcquireRawConsolidationLease,
  wrapConsolidationLease,
  type ConsolidationLease,
  type ConsolidationMemoryTarget,
  type ConsolidationToolTarget,
} from "../store/consolidation-lock.ts";
import {
  clearLocalAutomaticConsolidationProgress,
  consolidationIdentityHash,
  consolidationStateKey,
  deleteConsolidationCheckpoints,
  deleteObsoleteConsolidationCheckpoints,
  listConsolidationCheckpoints,
  readAutomaticConsolidationProgress,
  readConsolidationCheckpoint,
  recordLocalAutomaticConsolidationProgress,
  writeConsolidationCheckpoint,
  type ConsolidationCheckpoint,
  type ConsolidationFailureCode,
} from "../store/consolidation-state.ts";
import {
  requestConsolidationProposal,
  type ConsolidationProposalRequest,
  type ProposalOutcome,
} from "./consolidation-proposal.ts";
import type { DirectReviewContext } from "./review-memory-ops.ts";
import { chunkCharsFor, loadUsageSignals } from "./auto-consolidate.ts";

export type { ConsolidationToolTarget };

export type ConsolidationProgressReporter = (
  target: ConsolidationToolTarget,
  progress: MaintenanceProgress,
) => void;

export interface AutomaticSweepOptions {
  directCtx?: DirectReviewContext | null;
  projectName?: string | null;
  /** Project stores only sweep their memory target, reported as 'project'. */
  projectTarget?: boolean;
  /** Test/Dependency seams. */
  requestProposal?: (req: ConsolidationProposalRequest) => Promise<ProposalOutcome>;
  timeSeams?: TimeSeams;
  random?: () => number;
}

export interface AutomaticSweepResult extends OverflowSweepResult {
  /** At most one sanitized warning per failed target per trigger. */
  warnings: string[];
}

type TargetDisposition = "consolidated" | "deferred" | "failed" | "none";

interface TargetSweepOutcome {
  disposition: TargetDisposition;
  progressMade: boolean;
  reload: boolean;
  progress?: MaintenanceProgress;
  warning?: string;
  note?: string;
}

interface TargetSpec {
  target: ConsolidationMemoryTarget;
  toolTarget: ConsolidationToolTarget;
}

const MAX_REQUESTS_PER_TRIGGER = 6;
const MAX_RETRIES_PER_FAILING_BATCH = 2;
const MAX_REQUEST_TIMEOUT_MS = 45_000;
const MIN_TRIGGER_BUDGET_MS = 10_000;
const PROPOSAL_BATCH_START_CHARS = 2_000;
const PROPOSAL_BATCH_FLOOR_CHARS = CONSOLIDATION_CHUNK_CHARS_MIN;
const PROPOSAL_BATCH_GROWTH = 1.25;
const PROPOSAL_FAST_SUCCESS_MS = 10_000;
const RETRY_BACKOFF_BASE_MS = 500;
const RETRY_BACKOFF_MAX_MS = 5_000;
const OBSERVE_POLL_MIN_MS = 1_000;
const OBSERVE_POLL_MAX_MS = 2_000;

type FencedResult = "ok" | "not-owner" | "episode-changed" | "busy" | "storage";

function isFenceDeferred(result: FencedResult): boolean {
  return result === "not-owner" || result === "episode-changed" || result === "busy";
}

function takeConsolidationBatch(entries: string[], chunkChars: number, startIndex: number): string[] {
  const batch: string[] = [];
  let length = 0;
  for (let index = startIndex; index < entries.length; index++) {
    const entry = entries[index]!;
    const nextLength = batch.length === 0 ? entry.length : length + ENTRY_DELIMITER.length + entry.length;
    if (batch.length > 0 && nextLength > chunkChars) break;
    batch.push(entry);
    length = nextLength;
  }
  return batch;
}

function batchAnchorDigest(cursor: number, batch: string[]): string {
  return createHash("sha256").update(`${cursor}:${batch[0] ?? ""}`).digest("hex");
}

function nextBatchCharsOnSuccess(
  currentChars: number,
  fastSuccesses: number,
  elapsedMs: number,
  ceiling: number,
): { chars: number; fastSuccesses: number } {
  if (elapsedMs > PROPOSAL_FAST_SUCCESS_MS) return { chars: currentChars, fastSuccesses: 0 };
  const successes = fastSuccesses + 1;
  if (successes < 2) return { chars: currentChars, fastSuccesses: successes };
  return {
    chars: Math.min(ceiling, Math.ceil(currentChars * PROPOSAL_BATCH_GROWTH)),
    fastSuccesses: 0,
  };
}

function nextBatchCharsOnFailure(currentChars: number, ceiling: number, timedOut: boolean): number {
  if (!timedOut) return currentChars;
  const floor = Math.min(PROPOSAL_BATCH_FLOOR_CHARS, ceiling);
  return Math.max(floor, Math.floor(currentChars / 2));
}

function retryBackoffMs(retryNumber: number, random: () => number): number {
  const base = Math.min(RETRY_BACKOFF_MAX_MS, RETRY_BACKOFF_BASE_MS * (2 ** Math.max(0, retryNumber - 1)));
  const jitter = 0.5 + Math.max(0, Math.min(1, random())) * 0.5;
  return Math.max(0, Math.round(base * jitter));
}

const MAX_COMMIT_REJECTION_DETAIL_CHARS = 200;

function sanitizeCommitRejectionDetail(message: string | undefined): string {
  if (!message) return "";
  const collapsed = message.replace(/\s+/g, " ").trim();
  return collapsed.length <= MAX_COMMIT_REJECTION_DETAIL_CHARS
    ? collapsed
    : `${collapsed.slice(0, MAX_COMMIT_REJECTION_DETAIL_CHARS - 3)}...`;
}

function terminalWarning(toolTarget: ConsolidationToolTarget, reason: ConsolidationFailureCode): string {
  switch (reason) {
    case "deadline":
      return `⚠️ Auto-consolidation failed for '${toolTarget}': the consolidation deadline was reached after retries; no further changes were committed.`;
    case "provider":
      return `⚠️ Auto-consolidation failed for '${toolTarget}': the provider refused or rejected the request; no changes were committed.`;
    case "storage":
      return `⚠️ Auto-consolidation failed for '${toolTarget}': consolidation storage is unavailable; no untracked merge was started.`;
    case "invalid":
      return `⚠️ Auto-consolidation failed for '${toolTarget}': the model returned an invalid proposal; no changes were committed.`;
    case "no-progress":
      return `⚠️ Auto-consolidation failed for '${toolTarget}': a full pass found no valid shrink; entries may be distinct facts worth keeping — consider manual pruning.`;
    case "cancelled":
      return `⚠️ Auto-consolidation for '${toolTarget}' was cancelled.`;
    case "unknown":
      return `⚠️ Auto-consolidation failed for '${toolTarget}': the request ended unexpectedly without cancellation or deadline evidence; no changes were committed.`;
  }
}

function nextProgressDone(state: ConsolidationCheckpoint, batchLength: number): number {
  const done = state.progress.done + batchLength;
  return state.progress.total !== undefined ? Math.min(state.progress.total, done) : done;
}

function nextCursorAfterNoOp(cursor: number, batchLength: number, entryCount: number): number {
  if (entryCount <= 0) return 0;
  return (cursor + batchLength) % entryCount;
}

/**
 * The cursor indexes the deduplicated entry list the sweep presents, while a
 * commit reports raw on-disk rows. A replace can collapse duplicate copies
 * outside the batch, so counting edits drifts. Point at the first entry after
 * the batch that survived instead; with none left, review the appended adds.
 */
export function nextCursorAfterCommit(
  cursor: number,
  batchLength: number,
  addedCount: number,
  info: { entriesBefore: readonly string[]; entriesAfter: readonly string[] },
  scoped: boolean,
): number {
  if (!scoped) return 0;
  const before = [...new Set(info.entriesBefore)];
  const after = [...new Set(info.entriesAfter)];
  if (after.length === 0) return 0;
  const positions = new Map(after.map((entry, index) => [entry, index]));
  for (let index = cursor + batchLength; index < before.length; index++) {
    const position = positions.get(before[index]!);
    if (position !== undefined) return position;
  }
  return Math.max(0, after.length - addedCount) % after.length;
}

const runAutomaticTargetSweepEffect = Effect.fn("consolidationSweep.runTarget")(function* (
  pi: ExtensionAPI,
  store: MemoryStore,
  config: MemoryConfig,
  dbManager: DatabaseManager | null,
  item: TargetSpec,
  initialOpenAt: number,
  signal: AbortSignal | undefined,
  onProgress: ConsolidationProgressReporter | undefined,
  options: AutomaticSweepOptions,
  madeTracker: { made: boolean },
): Effect.fn.Return<TargetSweepOutcome, unknown> {
  const target = item.target;
  const toolTarget = item.toolTarget;
  const random = options.random ?? Math.random;
  const timeoutMs = Number.isFinite(config.consolidationTimeoutMs) && config.consolidationTimeoutMs > 0
    ? config.consolidationTimeoutMs
    : 180_000;
  const startedAt = yield* Clock.currentTimeMillis;
  const deadline = startedAt + timeoutMs;
  const ceiling = chunkCharsFor(config);
  const initialBatchChars = Math.min(PROPOSAL_BATCH_START_CHARS, ceiling);

  const identity = yield* Effect.tryPromise({
    try: () => store.getStorageIdentity(target),
    catch: error => error,
  });
  const identityHash = consolidationIdentityHash(identity);
  const context = consolidationLockContextFor(identity, target, toolTarget);

  const progressOf = (
    phase: MaintenanceProgress["phase"],
    done: number,
    total: number | undefined,
    reason?: ConsolidationFailureCode,
    remote = false,
  ): MaintenanceProgress => ({
    phase,
    done,
    ...(total !== undefined ? { total } : {}),
    remote,
    ...(reason !== undefined ? { reason } : {}),
  });

  let progressMade = false;
  let lastProgress: MaintenanceProgress = progressOf("consolidating", 0, undefined);
  const report = (progress: MaintenanceProgress): MaintenanceProgress => {
    const sanitized: MaintenanceProgress = { ...progress, remote: progress.remote ?? false };
    lastProgress = sanitized;
    recordLocalAutomaticConsolidationProgress(store, toolTarget, sanitized);
    onProgress?.(toolTarget, sanitized);
    return sanitized;
  };

  let lease: ConsolidationLease | null = null;
  let lastObservedKey = "";
  const lockStaleMs = consolidationLockStaleMs();
  while (!lease) {
    if (signal?.aborted) {
      const progress = report(progressOf("paused", lastProgress.done, lastProgress.total, "cancelled"));
      return { disposition: "deferred", progressMade: false, reload: false, progress };
    }
    const now = yield* Clock.currentTimeMillis;
    if (now >= deadline) {
      const progress = report(progressOf("paused", lastProgress.done, lastProgress.total, "deadline"));
      return { disposition: "deferred", progressMade: false, reload: false, progress };
    }

    let freshOwner = false;
    try {
      freshOwner = context.coordinator.hasFreshOwner(context.key, lockStaleMs);
    } catch {
      freshOwner = false;
    }
    if (!freshOwner) {
      // Takeover and commit serialize on the same short per-store mutation
      // lock. Only probe/take over after the cheap freshness check says the
      // lease is stale or released.
      const acquired = yield* Effect.tryPromise({
        try: () => withMarkdownMutationLock(identity, async () => {
          try {
            if (context.coordinator.hasFreshOwner(context.key, lockStaleMs)) return null;
          } catch {
            // Fall through to the atomic attempt.
          }
          return tryAcquireRawConsolidationLease(context);
        }),
        catch: error => error,
      }).pipe(Effect.result);
      if (acquired._tag === "Success" && acquired.success) {
        lease = yield* wrapConsolidationLease(context, acquired.success);
        break;
      }
    }

    // Another owner holds the target: observe silently, emit remote progress
    // at boundaries, and only compete after release or loss.
    const current = yield* Effect.tryPromise({
      try: () => store.readOpenOverflowEpisode(target),
      catch: error => error,
    }).pipe(Effect.result);
    if (current._tag === "Failure") {
      const remaining = deadline - (yield* Clock.currentTimeMillis);
      const sleepMs = Math.max(0, Math.min(OBSERVE_POLL_MIN_MS, remaining));
      if (sleepMs > 0) yield* Effect.sleep(sleepMs);
      continue;
    }
    if (!current.success || current.success.episode.openAt !== initialOpenAt) {
      return { disposition: "deferred", progressMade: false, reload: true };
    }
    const remoteProgress = yield* Effect.tryPromise({
      try: () => readAutomaticConsolidationProgress(dbManager, store, toolTarget),
      catch: error => error,
    }).pipe(Effect.result);
    if (remoteProgress._tag === "Success" && remoteProgress.success) {
      const key = JSON.stringify(remoteProgress.success);
      if (key !== lastObservedKey) {
        lastObservedKey = key;
        report({ ...remoteProgress.success, remote: remoteProgress.success.remote ?? true });
      }
    }
    const delay = Math.floor(
      OBSERVE_POLL_MIN_MS + Math.max(0, Math.min(1, random())) * (OBSERVE_POLL_MAX_MS - OBSERVE_POLL_MIN_MS),
    );
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    const sleepMs = Math.max(0, Math.min(delay, remaining));
    if (sleepMs > 0) yield* Effect.sleep(sleepMs);
  }

  const ownedLease = lease;
  const owned = yield* Effect.gen(function* () {
    const current = yield* Effect.tryPromise({
      try: () => store.readOpenOverflowEpisode(target),
      catch: error => error,
    }).pipe(Effect.result);
    if (current._tag === "Failure") {
      const progress = report(progressOf("failed", 0, undefined, "storage"));
      clearLocalAutomaticConsolidationProgress(store, toolTarget);
      return {
        disposition: "failed" as const,
        progressMade: false,
        reload: false,
        progress,
        ...(config.autoConsolidationWarnOnFailure !== false
          ? { warning: terminalWarning(toolTarget, "storage") }
          : {}),
      };
    }
    if (!current.success || current.success.episode.openAt !== initialOpenAt) {
      return { disposition: "deferred" as const, progressMade: false, reload: true };
    }
    const openAt = current.success.episode.openAt;
    const configuredGrace = config.overflowGraceMs;
    const graceMs = typeof configuredGrace === "number" && Number.isFinite(configuredGrace) && configuredGrace >= 0
      ? configuredGrace
      : DEFAULT_OVERFLOW_GRACE_MS;
    const eligibleNow = yield* Clock.currentTimeMillis;
    if (eligibleNow - openAt < graceMs) {
      return { disposition: "deferred" as const, progressMade: false, reload: false };
    }
    if (signal?.aborted) {
      const progress = report(progressOf("paused", 0, undefined, "cancelled"));
      return { disposition: "deferred" as const, progressMade: false, reload: false, progress };
    }

    const currentKey = consolidationStateKey(identityHash, toolTarget, openAt);
    const readResult = yield* Effect.sync(() => {
      try {
        return { ok: true as const, result: readConsolidationCheckpoint(dbManager, currentKey) };
      } catch (error) {
        return { ok: false as const, error };
      }
    });
    if (!readResult.ok) {
      const progress = report(progressOf("failed", 0, undefined, "storage"));
      clearLocalAutomaticConsolidationProgress(store, toolTarget);
      return {
        disposition: "failed" as const,
        progressMade: false,
        reload: false,
        progress,
        ...(config.autoConsolidationWarnOnFailure !== false
          ? { warning: terminalWarning(toolTarget, "storage") }
          : {}),
      };
    }

    const snapshotResult = yield* Effect.tryPromise({
      try: () => store.readTargetForConsolidation(target),
      catch: error => error,
    }).pipe(Effect.result);
    if (snapshotResult._tag === "Failure") {
      const progress = report(progressOf("failed", 0, undefined, "storage"));
      clearLocalAutomaticConsolidationProgress(store, toolTarget);
      return {
        disposition: "failed" as const,
        progressMade: false,
        reload: false,
        progress,
        ...(config.autoConsolidationWarnOnFailure !== false
          ? { warning: terminalWarning(toolTarget, "storage") }
          : {}),
      };
    }
    let snapshot = snapshotResult.success;
    let state: ConsolidationCheckpoint | null = readResult.result.state;
    let malformed = readResult.result.malformed;

    const runFenced = Effect.fn("consolidationSweep.runFenced")(function* (
      operation: () => void | Promise<void>,
    ): Effect.fn.Return<FencedResult> {
      if (!ownedLease.isOwner()) return "not-owner";
      return yield* Effect.tryPromise({
        try: () => withMarkdownMutationLock(identity, async (): Promise<FencedResult> => {
          if (!ownedLease.isOwner()) return "not-owner";
          const episode = (await readOverflowEpisodes(store.getMemoryDir()))[identity];
          if (!episode || episode.openAt !== openAt) return "episode-changed";
          await operation();
          return "ok";
        }),
        catch: error => error,
      }).pipe(
        Effect.result,
        Effect.map((result): FencedResult => {
          if (result._tag === "Success") return result.success;
          const message = result.failure instanceof Error ? result.failure.message : String(result.failure);
          return /already in progress/i.test(message) ? "busy" : "storage";
        }),
      );
    });

    const persistState = (next: ConsolidationCheckpoint): Effect.Effect<FencedResult> =>
      runFenced(() => {
        writeConsolidationCheckpoint(dbManager, currentKey, next);
        deleteObsoleteConsolidationCheckpoints(dbManager, identityHash, toolTarget, currentKey);
      });

    const storageFailure = Effect.fn("consolidationSweep.storageFailure")(function* (
      reload: boolean,
    ): Effect.fn.Return<TargetSweepOutcome> {
      const progress = report(progressOf("failed", state!.progress.done, state!.progress.total, "storage"));
      clearLocalAutomaticConsolidationProgress(store, toolTarget);
      return {
        disposition: "failed" as const,
        progressMade,
        reload,
        progress,
        ...(config.autoConsolidationWarnOnFailure !== false
          ? { warning: terminalWarning(toolTarget, "storage") }
          : {}),
      };
    });

    const nowAtStart = yield* Clock.currentTimeMillis;

    // Reconcile pending intent and external revision changes before any model
    // request. Malformed state is discarded and rebuilt from disk.
    if (malformed) state = null;
    if (state) {
      if (state.pending) {
        report(progressOf(
          "recovering",
          state.progress.done,
          state.progress.total ?? snapshot.entries.length,
          undefined,
        ));
        const pending = state.pending;
        if (snapshot.revision === pending.afterRevision) {
          const done = state.progress.total !== undefined
            ? Math.min(state.progress.total, state.progress.done + pending.batchDigests.length)
            : state.progress.done + pending.batchDigests.length;
          state = {
            ...state,
            revision: pending.afterRevision,
            cursor: pending.nextCursor,
            batchChars: pending.nextBatchChars,
            fastSuccesses: pending.nextFastSuccesses,
            retryCount: 0,
            failingBatchDigest: null,
            noProgressEntries: 0,
            pending: undefined,
            progress: {
              phase: "consolidating",
              done,
              ...(state.progress.total !== undefined ? { total: state.progress.total } : {}),
            },
            updatedAt: nowAtStart,
          };
          progressMade = true;
          madeTracker.made = true;
        } else if (snapshot.revision === pending.beforeRevision) {
          state = {
            ...state,
            revision: snapshot.revision,
            pending: undefined,
            updatedAt: nowAtStart,
          };
        } else {
          state = {
            ...state,
            revision: snapshot.revision,
            cursor: 0,
            retryCount: 0,
            failingBatchDigest: null,
            noProgressEntries: 0,
            pending: undefined,
            progress: { phase: "consolidating", done: 0, total: snapshot.entries.length },
            updatedAt: nowAtStart,
          };
        }
      } else if (state.revision !== snapshot.revision) {
        state = {
          ...state,
          revision: snapshot.revision,
          cursor: 0,
          noProgressEntries: 0,
          retryCount: 0,
          failingBatchDigest: null,
          progress: { phase: "consolidating", done: 0, total: snapshot.entries.length },
          updatedAt: nowAtStart,
        };
      }

      if (state.outcome === "complete" || state.outcome === "no-progress" || state.outcome === "failed") {
        const terminalPhase = state.outcome === "complete" ? "complete" : "failed";
        const reason = state.outcome === "complete"
          ? undefined
          : state.outcome === "no-progress" ? "no-progress" : (state.reason ?? "unknown");
        const terminalNow = yield* Clock.currentTimeMillis;
        const finalized = yield* runFenced(async () => {
          await updateOverflowEpisodes(store.getMemoryDir(), (episodeState) => {
            const episode = episodeState[identity];
            if (episode && episode.openAt === openAt) {
              episodeState[identity] = {
                ...episode,
                openAt: null,
                cooldownUntil: terminalNow + store.overflowCooldownWindowMs(),
              };
            }
          });
          deleteConsolidationCheckpoints(dbManager, identityHash, toolTarget);
        });
        if (isFenceDeferred(finalized)) {
          return { disposition: "deferred" as const, progressMade, reload: progressMade };
        }
        if (finalized === "storage") {
          const progress = report(progressOf("failed", state.progress.done, state.progress.total, "storage"));
          clearLocalAutomaticConsolidationProgress(store, toolTarget);
          return {
            disposition: "failed" as const,
            progressMade,
            reload: progressMade,
            progress,
            ...(config.autoConsolidationWarnOnFailure !== false
              ? { warning: terminalWarning(toolTarget, "storage") }
              : {}),
          };
        }
        const progress = report(progressOf(terminalPhase, state.progress.done, state.progress.total, reason));
        clearLocalAutomaticConsolidationProgress(store, toolTarget);
        return {
          disposition: state.outcome === "complete" ? "consolidated" as const : "failed" as const,
          progressMade,
          reload: state.outcome === "complete" || progressMade,
          progress,
          ...(state.outcome !== "complete" && config.autoConsolidationWarnOnFailure !== false
            ? { warning: terminalWarning(toolTarget, reason ?? "unknown") }
            : {}),
        };
      }
    }

    const generation = state ? state.owner.generation + 1 : 1;
    if (!state || malformed) {
      state = {
        version: 1,
        identityHash,
        target,
        toolTarget,
        openAt,
        revision: snapshot.revision,
        cursor: 0,
        batchChars: initialBatchChars,
        fastSuccesses: 0,
        retryCount: 0,
        failingBatchDigest: null,
        noProgressEntries: 0,
        nextEligibleAt: 0,
        outcome: "active",
        progress: { phase: "consolidating", done: 0, total: snapshot.entries.length },
        owner: { token: ownedLease.token, pid: process.pid, generation, startedAt: nowAtStart },
        updatedAt: nowAtStart,
      };
    }

    if (state.nextEligibleAt > nowAtStart && !state.pending) {
      const pausedReason = state.reason ?? "provider";
      const pausedState: ConsolidationCheckpoint = {
        ...state,
        outcome: "paused",
        reason: pausedReason,
        progress: {
          phase: "paused",
          done: state.progress.done,
          ...(state.progress.total !== undefined ? { total: state.progress.total } : {}),
        },
        updatedAt: nowAtStart,
      };
      const persistedPaused = yield* persistState(pausedState);
      if (isFenceDeferred(persistedPaused)) {
        const progress = report(progressOf("paused", state.progress.done, state.progress.total, pausedReason));
        return { disposition: "deferred" as const, progressMade, reload: false, progress };
      }
      if (persistedPaused === "storage") return yield* storageFailure(false);
      if (persistedPaused === "ok") state = pausedState;
      const progress = report(progressOf("paused", state.progress.done, state.progress.total, pausedReason));
      return { disposition: "deferred" as const, progressMade, reload: false, progress };
    }

    const activeState: ConsolidationCheckpoint = {
      ...state,
      outcome: "active",
      reason: undefined,
      nextEligibleAt: 0,
      owner: { token: ownedLease.token, pid: process.pid, generation, startedAt: nowAtStart },
      updatedAt: nowAtStart,
      progress: {
        phase: "consolidating",
        done: state.progress.done,
        ...(state.progress.total !== undefined ? { total: state.progress.total } : {}),
      },
    };
    const persisted = yield* persistState(activeState);
    if (isFenceDeferred(persisted)) {
      return { disposition: "deferred" as const, progressMade, reload: progressMade };
    }
    if (persisted === "storage") {
      const progress = report(progressOf("failed", activeState.progress.done, activeState.progress.total, "storage"));
      clearLocalAutomaticConsolidationProgress(store, toolTarget);
      return {
        disposition: "failed" as const,
        progressMade,
        reload: false,
        progress,
        ...(config.autoConsolidationWarnOnFailure !== false
          ? { warning: terminalWarning(toolTarget, "storage") }
          : {}),
      };
    }
    state = activeState;
    report(progressOf("consolidating", state.progress.done, state.progress.total));

    const finishTerminal = Effect.fn("consolidationSweep.finishTerminal")(function* (
      phase: "complete" | "failed",
      reason: ConsolidationFailureCode | undefined,
      disposition: "consolidated" | "failed",
      done: number,
      total: number | undefined,
      warningAllowed: boolean,
      note?: string,
    ): Effect.fn.Return<TargetSweepOutcome> {
      const terminalNow = yield* Clock.currentTimeMillis;
      const terminalState: ConsolidationCheckpoint = {
        ...state!,
        outcome: phase === "complete" ? "complete" : reason === "no-progress" ? "no-progress" : "failed",
        ...(reason !== undefined ? { reason } : {}),
        pending: undefined,
        progress: {
          phase,
          done,
          ...(total !== undefined ? { total } : {}),
        },
        owner: { token: ownedLease.token, pid: process.pid, generation, startedAt: state!.owner.startedAt },
        updatedAt: terminalNow,
      };
      const finalized = yield* runFenced(async () => {
        // Reconcile terminal state with the episode under the same lock before
        // clearing metadata; a crash after this point is reconciled without a
        // model call by the terminal branch on the next owner.
        writeConsolidationCheckpoint(dbManager, currentKey, terminalState);
        await updateOverflowEpisodes(store.getMemoryDir(), (episodeState) => {
          const episode = episodeState[identity];
          if (episode && episode.openAt === openAt) {
            episodeState[identity] = {
              ...episode,
              openAt: null,
              cooldownUntil: terminalNow + store.overflowCooldownWindowMs(),
            };
          }
        });
        deleteConsolidationCheckpoints(dbManager, identityHash, toolTarget);
      });
      if (isFenceDeferred(finalized)) {
        return {
          disposition: "deferred" as const,
          progressMade,
          reload: progressMade,
          ...(note ? { note } : {}),
        };
      }
      if (finalized === "storage") {
        const progress = report(progressOf("failed", done, total, "storage"));
        clearLocalAutomaticConsolidationProgress(store, toolTarget);
        return {
          disposition: "failed" as const,
          progressMade,
          reload: progressMade,
          progress,
          ...(note ? { note } : {}),
          ...(config.autoConsolidationWarnOnFailure !== false
            ? { warning: terminalWarning(toolTarget, "storage") }
            : {}),
        };
      }
      const progress = report(progressOf(phase, done, total, reason));
      clearLocalAutomaticConsolidationProgress(store, toolTarget);
      return {
        disposition,
        progressMade,
        reload: disposition === "consolidated" || progressMade,
        progress,
        ...(note ? { note } : {}),
        ...(warningAllowed && reason !== undefined && reason !== "cancelled"
          && config.autoConsolidationWarnOnFailure !== false
          ? { warning: terminalWarning(toolTarget, reason) }
          : {}),
      };
    });

    const persistPaused = Effect.fn("consolidationSweep.persistPaused")(function* (
      nextState: ConsolidationCheckpoint,
      reason: ConsolidationFailureCode,
      nextEligibleAt = 0,
    ): Effect.fn.Return<{ result: FencedResult; state: ConsolidationCheckpoint }> {
      const pausedState: ConsolidationCheckpoint = {
        ...nextState,
        outcome: "paused",
        reason,
        nextEligibleAt,
        progress: {
          phase: "paused",
          done: nextState.progress.done,
          ...(nextState.progress.total !== undefined ? { total: nextState.progress.total } : {}),
        },
      };
      const result = yield* persistState(pausedState);
      return { result, state: pausedState };
    });

    const assertCommitFence = () => {
      if (!ownedLease.isOwner()) {
        throw new Error("consolidation-fenced: lease lost before publication");
      }
      const existing = readConsolidationCheckpoint(dbManager, currentKey);
      if (!existing.state
        || existing.state.owner.token !== ownedLease.token
        || existing.state.openAt !== openAt) {
        throw new Error("consolidation-fenced: checkpoint owner changed");
      }
    };

    let requestsUsed = 0;
    while (true) {
      if (ownedLease.isLost()) {
        return { disposition: "deferred" as const, progressMade, reload: progressMade };
      }
      if (signal?.aborted) {
        const next = { ...state!, outcome: "paused" as const, reason: "cancelled" as const };
        const paused = yield* persistPaused(next, "cancelled");
        if (isFenceDeferred(paused.result)) {
          return { disposition: "deferred" as const, progressMade, reload: progressMade };
        }
        const progress = report(progressOf("paused", state!.progress.done, state!.progress.total, "cancelled"));
        return { disposition: "deferred" as const, progressMade, reload: progressMade, progress };
      }

      const now = yield* Clock.currentTimeMillis;
      const remaining = deadline - now;
      if (remaining < MIN_TRIGGER_BUDGET_MS) {
        const paused = yield* persistPaused(state!, "deadline");
        if (isFenceDeferred(paused.result)) {
          return { disposition: "deferred" as const, progressMade, reload: progressMade };
        }
        const progress = report(progressOf("paused", state!.progress.done, state!.progress.total, "deadline"));
        return { disposition: "deferred" as const, progressMade, reload: progressMade, progress };
      }

      if (requestsUsed >= MAX_REQUESTS_PER_TRIGGER) {
        const paused = yield* persistPaused(state!, state!.reason ?? "deadline");
        if (isFenceDeferred(paused.result)) {
          return { disposition: "deferred" as const, progressMade, reload: progressMade };
        }
        const progress = report(progressOf("paused", state!.progress.done, state!.progress.total));
        return {
          disposition: "deferred" as const,
          progressMade,
          reload: progressMade,
          progress,
          ...(progressMade
            ? { note: `Overflow consolidation for '${toolTarget}' made partial progress and will continue on a later trigger.` }
            : {}),
        };
      }

      const snapshotRead = yield* Effect.tryPromise({
        try: () => store.readTargetForConsolidation(target),
        catch: error => error,
      }).pipe(Effect.result);
      if (snapshotRead._tag === "Failure") return yield* storageFailure(false);
      snapshot = snapshotRead.success;

      if (snapshot.revision !== state!.revision) {
        const reset: ConsolidationCheckpoint = {
          ...state!,
          revision: snapshot.revision,
          cursor: 0,
          noProgressEntries: 0,
          retryCount: 0,
          failingBatchDigest: null,
          pending: undefined,
          progress: { phase: "consolidating", done: 0, total: snapshot.entries.length },
          updatedAt: now,
        };
        const persistedReset = yield* persistState(reset);
        if (isFenceDeferred(persistedReset)) {
          return { disposition: "deferred" as const, progressMade, reload: progressMade };
        }
        if (persistedReset === "storage") return yield* storageFailure(false);
        state = reset;
      }

      if (snapshot.entries.length === 0 || snapshot.usage <= snapshot.goal) {
        const total = state!.progress.total ?? snapshot.entries.length;
        return yield* finishTerminal("complete", undefined, "consolidated", total, total, false);
      }

      const entries = snapshot.entries;
      let cursor = state!.cursor;
      if (cursor >= entries.length) {
        cursor = 0;
        state = { ...state!, cursor: 0 };
      }
      const batch = takeConsolidationBatch(entries, state!.batchChars, cursor);
      const scoped = !(cursor === 0 && batch.length === entries.length);
      const anchor = batchAnchorDigest(cursor, batch);
      if (state!.failingBatchDigest !== anchor) {
        state = { ...state!, failingBatchDigest: anchor, retryCount: 0 };
      }
      const requestTimeoutMs = Math.max(1, Math.min(MAX_REQUEST_TIMEOUT_MS, remaining));
      const usageSignals = loadUsageSignals(
        dbManager,
        config,
        target,
        toolTarget,
        options.projectName ?? null,
      );
      const request = options.requestProposal ?? requestConsolidationProposal;

      const proposalResult = yield* Effect.tryPromise({
        try: () => request({
          target,
          toolTarget,
          entries: batch,
          scoped,
          usageSignals,
          config,
          pi,
          directCtx: options.directCtx ?? null,
          timeoutMs: requestTimeoutMs,
          signal,
        }),
        catch: error => error,
      }).pipe(Effect.result);
      requestsUsed++;

      if (signal?.aborted) {
        const paused = yield* persistPaused(state!, "cancelled");
        if (isFenceDeferred(paused.result)) {
          return { disposition: "deferred" as const, progressMade, reload: progressMade };
        }
        const progress = report(progressOf("paused", state!.progress.done, state!.progress.total, "cancelled"));
        return { disposition: "deferred" as const, progressMade, reload: progressMade, progress };
      }
      if (ownedLease.isLost()) {
        // A replaced owner discards its response and leaves the successor's
        // lease, checkpoint and episode untouched.
        return { disposition: "deferred" as const, progressMade, reload: progressMade };
      }

      const outcome: ProposalOutcome = proposalResult._tag === "Success"
        ? proposalResult.success
        : {
          ok: false,
          reason: "unknown",
          message: "proposal request failed",
          retryable: false,
          elapsedMs: 0,
        };

      if (!outcome.ok) {
        if (outcome.reason === "cancelled") {
          const paused = yield* persistPaused(state!, "cancelled");
          if (isFenceDeferred(paused.result)) {
            return { disposition: "deferred" as const, progressMade, reload: progressMade };
          }
          const progress = report(progressOf("paused", state!.progress.done, state!.progress.total, "cancelled"));
          return { disposition: "deferred" as const, progressMade, reload: progressMade, progress };
        }

        const retryable = outcome.retryable ?? (outcome.reason === "deadline");
        if (retryable) {
          const nextRetry = state!.retryCount + 1;
          if (nextRetry > MAX_RETRIES_PER_FAILING_BATCH) {
            const failureReason: ConsolidationFailureCode =
              outcome.reason === "deadline" || outcome.reason === "storage" || outcome.reason === "invalid"
                ? outcome.reason
                : outcome.reason === "unknown" ? "unknown" : "provider";
            if (failureReason === "storage" || failureReason === "invalid") {
              return yield* finishTerminal(
                "failed",
                failureReason,
                "failed",
                state!.progress.done,
                state!.progress.total,
                true,
              );
            }
            return yield* finishTerminal(
              "failed",
              failureReason,
              "failed",
              state!.progress.done,
              state!.progress.total,
              true,
            );
          }

          const nextChars = nextBatchCharsOnFailure(state!.batchChars, ceiling, outcome.reason === "deadline");
          const retryBase: ConsolidationCheckpoint = {
            ...state!,
            batchChars: nextChars,
            fastSuccesses: 0,
            failingBatchDigest: anchor,
            retryCount: nextRetry,
            updatedAt: now,
          };
          const remainingAfter = deadline - (yield* Clock.currentTimeMillis);
          const retryAfterMs = outcome.retryAfterMs;
          const maxSleepWithinBudget = Math.max(0, remainingAfter - MIN_TRIGGER_BUDGET_MS);
          if (remainingAfter < MIN_TRIGGER_BUDGET_MS
            || (retryAfterMs !== undefined && retryAfterMs > maxSleepWithinBudget)) {
            const nextEligibleAt = retryAfterMs !== undefined && retryAfterMs > 0
              ? (yield* Clock.currentTimeMillis) + retryAfterMs
              : 0;
            const paused = yield* persistPaused(retryBase, "deadline", nextEligibleAt);
            if (isFenceDeferred(paused.result)) {
              return { disposition: "deferred" as const, progressMade, reload: progressMade };
            }
            if (paused.result === "storage") return yield* storageFailure(false);
            const progress = report(progressOf("paused", retryBase.progress.done, retryBase.progress.total, "deadline"));
            return {
              disposition: "deferred" as const,
              progressMade,
              reload: progressMade,
              progress,
              ...(progressMade
                ? { note: `Overflow consolidation for '${toolTarget}' made partial progress and will continue on a later trigger.` }
                : {}),
            };
          }

          const retryState: ConsolidationCheckpoint = {
            ...retryBase,
            outcome: "active",
            reason: undefined,
            nextEligibleAt: 0,
            progress: {
              phase: "consolidating",
              done: retryBase.progress.done,
              ...(retryBase.progress.total !== undefined ? { total: retryBase.progress.total } : {}),
            },
          };
          const persistedRetry = yield* persistState(retryState);
          if (isFenceDeferred(persistedRetry)) {
            return { disposition: "deferred" as const, progressMade, reload: progressMade };
          }
          if (persistedRetry === "storage") return yield* storageFailure(false);
          state = retryState;
          if (outcome.reason !== "deadline") {
            const delay = retryAfterMs !== undefined && retryAfterMs > 0
              ? Math.min(retryAfterMs, maxSleepWithinBudget)
              : Math.min(retryBackoffMs(nextRetry, random), maxSleepWithinBudget);
            if (delay > 0) yield* Effect.sleep(delay);
          }
          continue;
        }

        if (outcome.reason === "storage") return yield* storageFailure(false);
        if (outcome.reason === "deadline") {
          return yield* finishTerminal(
            "failed",
            "deadline",
            "failed",
            state!.progress.done,
            state!.progress.total,
            true,
          );
        }
        if (outcome.reason === "invalid" || outcome.reason === "provider" || outcome.reason === "unknown") {
          return yield* finishTerminal(
            "failed",
            outcome.reason,
            "failed",
            state!.progress.done,
            state!.progress.total,
            true,
          );
        }
        return yield* finishTerminal(
          "failed",
          "unknown",
          "failed",
          state!.progress.done,
          state!.progress.total,
          true,
        );
      }

      // Proposal succeeded: a successful batch clears per-batch retry state.
      const adaptive = nextBatchCharsOnSuccess(
        state!.batchChars,
        state!.fastSuccesses,
        outcome.elapsedMs,
        ceiling,
      );

      if (outcome.edits.length === 0) {
        const nextCursor = nextCursorAfterNoOp(cursor, batch.length, entries.length);
        const noProgressEntries = state!.noProgressEntries + batch.length;
        const nextDone = nextProgressDone(state!, batch.length);
        if (noProgressEntries >= entries.length) {
          return yield* finishTerminal(
            "failed",
            "no-progress",
            "failed",
            nextDone,
            state!.progress.total,
            true,
          );
        }
        const nextState: ConsolidationCheckpoint = {
          ...state!,
          revision: snapshot.revision,
          cursor: nextCursor,
          batchChars: adaptive.chars,
          fastSuccesses: adaptive.fastSuccesses,
          retryCount: 0,
          failingBatchDigest: null,
          noProgressEntries,
          progress: {
            phase: "consolidating",
            done: nextDone,
            ...(state!.progress.total !== undefined ? { total: state!.progress.total } : {}),
          },
          updatedAt: yield* Clock.currentTimeMillis,
        };
        const persistedNext = yield* persistState(nextState);
        if (isFenceDeferred(persistedNext)) {
          return { disposition: "deferred" as const, progressMade, reload: progressMade };
        }
        if (persistedNext === "storage") return yield* storageFailure(false);
        state = nextState;
        report(progressOf("consolidating", state.progress.done, state.progress.total));
        continue;
      }

      let finalState: ConsolidationCheckpoint | null = null;
      const nextDone = nextProgressDone(state!, batch.length);
      const addedInBatch = outcome.edits.filter((edit) => edit.action === "add").length;
      const commitNow = yield* Clock.currentTimeMillis;
      const commitResult = yield* Effect.tryPromise({
        try: () => store.commitConsolidationEdits(target, outcome.edits as ConsolidationEditInput[], {
          expectedRevision: snapshot.revision,
          presentedEntries: batch,
          cursor,
          signal,
          validateOwnership: () => ownedLease.isOwner(),
          nextCursor: ({ cursor: currentCursor, entriesBefore, entriesAfter }) =>
            nextCursorAfterCommit(currentCursor, batch.length, addedInBatch, { entriesBefore, entriesAfter }, scoped),
          nextBatchChars: adaptive.chars,
          nextFastSuccesses: adaptive.fastSuccesses,
          onBeforePublish: (pending) => {
            assertCommitFence();
            const pendingState: ConsolidationCheckpoint = {
              ...state!,
              pending,
              outcome: "active",
              reason: undefined,
              owner: { token: ownedLease.token, pid: process.pid, generation, startedAt: state!.owner.startedAt },
              updatedAt: commitNow,
            };
            writeConsolidationCheckpoint(dbManager, currentKey, pendingState);
            deleteObsoleteConsolidationCheckpoints(dbManager, identityHash, toolTarget, currentKey);
          },
          onAfterPublish: ({ pending, ...info }: ConsolidationCommitInfo & { pending: ConsolidationPendingCommit }) => {
            // The atomic rename has landed; even if a later fence/checkpoint
            // write fails or the fiber is interrupted, this trigger has
            // partial progress to reload from disk.
            madeTracker.made = true;
            progressMade = true;
            assertCommitFence();
            const committed: ConsolidationCheckpoint = {
              ...state!,
              revision: info.revisionAfter,
              cursor: pending.nextCursor,
              batchChars: adaptive.chars,
              fastSuccesses: adaptive.fastSuccesses,
              retryCount: 0,
              failingBatchDigest: null,
              noProgressEntries: 0,
              nextEligibleAt: 0,
              outcome: "active",
              reason: undefined,
              pending: undefined,
              progress: {
                phase: "consolidating",
                done: nextDone,
                ...(state!.progress.total !== undefined ? { total: state!.progress.total } : {}),
              },
              owner: { token: ownedLease.token, pid: process.pid, generation, startedAt: state!.owner.startedAt },
              updatedAt: commitNow,
            };
            writeConsolidationCheckpoint(dbManager, currentKey, committed);
            deleteObsoleteConsolidationCheckpoints(dbManager, identityHash, toolTarget, currentKey);
            finalState = committed;
          },
        }),
        catch: error => error,
      }).pipe(Effect.result);

      if (commitResult._tag === "Failure") {
        const message = commitResult.failure instanceof Error ? commitResult.failure.message : String(commitResult.failure);
        if (/already in progress/i.test(message)) {
          // Mutation-lock contention is not a provider failure; leave the
          // episode eligible and do not consume a retry.
          return { disposition: "deferred" as const, progressMade, reload: progressMade };
        }
        return yield* storageFailure(false);
      }
      const commit = commitResult.success;
      if (!commit.ok) {
        if (commit.reason === "no-shrink") {
          const nextCursor = nextCursorAfterNoOp(cursor, batch.length, entries.length);
          const noProgressEntries = state!.noProgressEntries + batch.length;
          if (noProgressEntries >= entries.length) {
            return yield* finishTerminal(
              "failed",
              "no-progress",
              "failed",
              nextDone,
              state!.progress.total,
              true,
            );
          }
          const nextState: ConsolidationCheckpoint = {
            ...state!,
            revision: snapshot.revision,
            cursor: nextCursor,
            batchChars: adaptive.chars,
            fastSuccesses: adaptive.fastSuccesses,
            retryCount: 0,
            failingBatchDigest: null,
            noProgressEntries,
            progress: {
              phase: "consolidating",
              done: nextDone,
              ...(state!.progress.total !== undefined ? { total: state!.progress.total } : {}),
            },
            updatedAt: yield* Clock.currentTimeMillis,
          };
          const persistedNext = yield* persistState(nextState);
          if (isFenceDeferred(persistedNext)) {
            return { disposition: "deferred" as const, progressMade, reload: progressMade };
          }
          if (persistedNext === "storage") return yield* storageFailure(false);
          state = nextState;
          report(progressOf("consolidating", state.progress.done, state.progress.total));
          continue;
        }
        if (commit.reason === "stale") {
          const latest = yield* Effect.tryPromise({
            try: () => store.readTargetForConsolidation(target),
            catch: error => error,
          }).pipe(Effect.result);
          const currentRevision = latest._tag === "Success" ? latest.success.revision : snapshot.revision;
          const total = latest._tag === "Success" ? latest.success.entries.length : state!.progress.total;
          const reset: ConsolidationCheckpoint = {
            ...state!,
            revision: currentRevision,
            cursor: 0,
            batchChars: state!.batchChars,
            fastSuccesses: 0,
            retryCount: 0,
            failingBatchDigest: null,
            noProgressEntries: 0,
            pending: undefined,
            outcome: "active",
            progress: { phase: "consolidating", done: 0, ...(total !== undefined ? { total } : {}) },
            updatedAt: yield* Clock.currentTimeMillis,
          };
          const persistedReset = yield* persistState(reset);
          if (isFenceDeferred(persistedReset)) {
            return { disposition: "deferred" as const, progressMade, reload: progressMade };
          }
          if (persistedReset === "storage") return yield* storageFailure(true);
          state = reset;
          report(progressOf("consolidating", state.progress.done, state.progress.total));
          return {
            disposition: "deferred" as const,
            progressMade,
            reload: true,
            note: `Overflow consolidation for '${toolTarget}' discarded a stale proposal after a concurrent memory write; it will resume from the current revision.`,
          };
        }
        if (commit.reason === "not-owner") {
          return { disposition: "deferred" as const, progressMade, reload: progressMade };
        }
        if (commit.reason === "cancelled") {
          const progress = report(progressOf("paused", state!.progress.done, state!.progress.total, "cancelled"));
          return { disposition: "deferred" as const, progressMade, reload: progressMade, progress };
        }
        if (commit.reason === "storage") return yield* storageFailure(true);
        const rejectionDetail = sanitizeCommitRejectionDetail(commit.message);
        const rejectionNote = `Overflow consolidation for '${toolTarget}' rejected the proposed edits (${commit.reason})`
          + (rejectionDetail ? `: ${rejectionDetail}` : ".");
        return yield* finishTerminal(
          "failed",
          "invalid",
          "failed",
          nextDone,
          state!.progress.total,
          true,
          rejectionNote,
        );
      }

      progressMade = true;
      madeTracker.made = true;
      const wasUnfinalized = !commit.finalized;
      const committedState: ConsolidationCheckpoint | null = finalState;
      const nextState: ConsolidationCheckpoint = committedState ?? {
        ...state!,
        revision: commit.info.revisionAfter,
        cursor: commit.pending.nextCursor,
        batchChars: adaptive.chars,
        fastSuccesses: adaptive.fastSuccesses,
        retryCount: 0,
        failingBatchDigest: null,
        noProgressEntries: 0,
        pending: undefined,
        progress: {
          phase: "consolidating",
          done: nextDone,
          ...(state!.progress.total !== undefined ? { total: state!.progress.total } : {}),
        },
        updatedAt: commitNow,
      };
      state = nextState;
      if (wasUnfinalized) {
        if (ownedLease.isLost()) {
          return { disposition: "deferred" as const, progressMade, reload: true };
        }
        return {
          disposition: "failed" as const,
          progressMade,
          reload: true,
          ...(config.autoConsolidationWarnOnFailure !== false
            ? { warning: terminalWarning(toolTarget, "storage") }
            : {}),
        };
      }

      report(progressOf("consolidating", nextState.progress.done, nextState.progress.total));
      if (commit.info.usageAfter <= snapshot.goal) {
        const total = nextState.progress.total ?? commit.info.entriesAfter.length;
        const terminal = yield* finishTerminal("complete", undefined, "consolidated", total, total, false);
        return commit.warning
          ? {
            ...terminal,
            note: `Overflow consolidation for '${toolTarget}' committed, but SQLite search sync was degraded.`,
          }
          : terminal;
      }
      continue;
    }
  }).pipe(Effect.ensuring(ownedLease.release()));

  return owned;
});

interface AutomaticSweepInvocation {
  pi: ExtensionAPI;
  store: MemoryStore;
  config: MemoryConfig;
  dbManager: DatabaseManager | null;
  signal?: AbortSignal;
  onProgress?: ConsolidationProgressReporter;
  options: AutomaticSweepOptions;
}

function isActiveProgressPhase(phase: MaintenanceProgress["phase"]): boolean {
  return phase === "consolidating" || phase === "recovering" || phase === "discovering" || phase === "indexing";
}

async function runAutomaticTargetSweep(invocation: AutomaticSweepInvocation, item: TargetSpec): Promise<TargetSweepOutcome> {
  const { pi, store, config, dbManager, signal, onProgress, options } = invocation;
  const lastProgressRef: { current: MaintenanceProgress } = {
    current: { phase: "idle", done: 0, remote: false },
  };
  const finalize = (outcome: TargetSweepOutcome): TargetSweepOutcome => {
    const active = isActiveProgressPhase(lastProgressRef.current.phase)
      || (outcome.progress !== undefined && isActiveProgressPhase(outcome.progress.phase));
    if (!active) return outcome;
    const idle: MaintenanceProgress = { phase: "idle", done: 0, remote: false };
    lastProgressRef.current = idle;
    recordLocalAutomaticConsolidationProgress(store, item.toolTarget, idle);
    onProgress?.(item.toolTarget, idle);
    return outcome;
  };

  const now = (options.timeSeams?.now ?? Date.now)();
  let open: {
    identity: string;
    episode: { openAt: number; cooldownUntil: number };
  } | null = null;
  try {
    open = await store.readOpenOverflowEpisode(item.target);
  } catch {
    return { disposition: "none", progressMade: false, reload: false };
  }
  if (!open) return { disposition: "none", progressMade: false, reload: false };
  const configuredGrace = config.overflowGraceMs;
  const graceMs = typeof configuredGrace === "number" && Number.isFinite(configuredGrace) && configuredGrace >= 0
    ? configuredGrace
    : DEFAULT_OVERFLOW_GRACE_MS;
  if (now - open.episode.openAt < graceMs) return { disposition: "none", progressMade: false, reload: false };

  const makeTracker = (progress: MaintenanceProgress): void => {
    lastProgressRef.current = progress;
  };
  const trackProgress: ConsolidationProgressReporter = (targetKey, progress) => {
    makeTracker(progress);
    onProgress?.(targetKey, progress);
  };
  const emit = (progress: MaintenanceProgress): void => {
    makeTracker(progress);
    recordLocalAutomaticConsolidationProgress(store, item.toolTarget, progress);
    onProgress?.(item.toolTarget, progress);
  };
  const madeTracker = { made: false };

  try {
    const program = runAutomaticTargetSweepEffect(
      pi,
      store,
      config,
      dbManager,
      item,
      open.episode.openAt,
      signal,
      trackProgress,
      options,
      madeTracker,
    );
    const effect = options.timeSeams ? withTimeSeams(program, options.timeSeams) : program;
    const outcome = await runAbortable(effect, signal);
    return finalize(outcome);
  } catch {
    if (signal?.aborted) {
      const progress: MaintenanceProgress = {
        phase: "paused",
        done: lastProgressRef.current.done,
        ...(lastProgressRef.current.total !== undefined ? { total: lastProgressRef.current.total } : {}),
        remote: false,
        reason: "cancelled",
      };
      emit(progress);
      return finalize({
        disposition: "deferred",
        progressMade: madeTracker.made,
        reload: madeTracker.made,
        progress,
      });
    }
    const progress: MaintenanceProgress = {
      phase: "failed",
      done: lastProgressRef.current.done,
      ...(lastProgressRef.current.total !== undefined ? { total: lastProgressRef.current.total } : {}),
      remote: false,
      reason: "unknown",
    };
    emit(progress);
    clearLocalAutomaticConsolidationProgress(store, item.toolTarget);
    return finalize({
      disposition: "failed",
      progressMade: false,
      reload: false,
      progress,
      ...(config.autoConsolidationWarnOnFailure !== false
        ? { warning: terminalWarning(item.toolTarget, "unknown") }
        : {}),
    });
  }
}

export async function runAutomaticSweep(
  pi: ExtensionAPI,
  store: MemoryStore,
  config: MemoryConfig,
  dbManager: DatabaseManager | null,
  signal?: AbortSignal,
  onProgress?: ConsolidationProgressReporter,
  options: AutomaticSweepOptions = {},
): Promise<AutomaticSweepResult> {
  const result: AutomaticSweepResult = {
    attempted: 0,
    consolidated: 0,
    deferred: 0,
    failed: 0,
    notes: [],
    warnings: [],
  };
  if (!store.isOverflowSweepEnabled()) return result;

  const targets: TargetSpec[] = options.projectTarget
    ? [{ target: "memory", toolTarget: "project" }]
    : [
      { target: "memory", toolTarget: "memory" },
      { target: "user", toolTarget: "user" },
      { target: "failure", toolTarget: "failure" },
    ];

  for (const item of targets) {
    if (signal?.aborted) break;
    const outcome = await runAutomaticTargetSweep(
      { pi, store, config, dbManager, signal, onProgress, options },
      item,
    );
    if (outcome.disposition === "none") continue;
    result.attempted++;
    if (outcome.disposition === "consolidated") result.consolidated++;
    else if (outcome.disposition === "failed") result.failed++;
    else result.deferred++;
    if (outcome.note) result.notes.push(outcome.note);
    if (outcome.warning) result.warnings.push(outcome.warning);
    if (outcome.reload || outcome.progressMade) {
      try {
        await store.refreshFromDisk();
      } catch {
        result.notes.push(`Overflow consolidation for '${item.toolTarget}' updated disk, but reloading the store failed.`);
      }
    }
  }
  return result;
}
