/**
 * Background review — learning loop that auto-saves memory every N turns.
 * Ported from hermes-agent/run_agent.py (_spawn_background_review, _memory_nudge_interval).
 *
 * Default transport: in-process complete() side-channel (preserves parent LLM cache).
 * Fallback when the direct transport is unavailable or fails: a `pi -p` child built by `execChildPrompt` in `pi-child-process.ts`, behind the process-tree watchdog.
 */

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { projectUserMessage } from "../user-message.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  buildMemoryTargetRoutingGuidance,
  COMBINED_REVIEW_PROMPT,
  DIRECT_OPERATIONS_REMINDER,
  DIRECT_REVIEW_SYSTEM_PROMPT,
  ENTRY_DELIMITER,
} from "../constants.ts";
import { MemoryStore } from "../store/memory-store.ts";
import { scanContent } from "../store/content-scanner.ts";
import { fenceMemoryContext, formatStoreExcerpt, formatStoreExcerptText } from "../prompt-context.ts";
import { DatabaseManager } from "../store/db.ts";
import type { MemoryConfig } from "../types.ts";
import type { EnsureMemoryReady } from "../memory-initialization.ts";
import { applyRecentMessageLimit, collectMessageParts } from "./message-parts.ts";
import { cleanChildStderr, execChildPrompt, resolveChildPiModel } from "./pi-child-process.ts";
import { resolveReviewCompletionTimeoutMs, runDirectMemoryCompletion, usesDirectTransport, type DirectReviewResult } from "./review-memory-ops.ts";

import { resolveProjectName, resolveProjectStore, type ProjectNameRef, type ProjectStoreRef } from "../project-context.ts";
import { makeTaskOwner, runAbortable } from "../effect/boundary.ts";
export interface BackgroundReviewOptions {
  ensureMemoryReady?: EnsureMemoryReady;
  dbManager?: DatabaseManager | null;
  projectName?: ProjectNameRef;
  deps?: BackgroundReviewDeps;
}

export interface BackgroundReviewDeps {
  runDirectReview?: typeof runDirectMemoryCompletion;
  execChildPrompt?: typeof execChildPrompt;
  /** Test-only hook: called synchronously when a review is triggered, before
   * its background fiber starts. */
  onReviewStarted?: () => void;
  /** Test-only hook: called once runReview() has fully settled (after the
   * fire-and-forget review work completes and activeReview clears),
   * since production callers never await runReview() directly. */
  onReviewSettled?: () => void;
  /** Test-only override for session_shutdown's wait bound. */
  shutdownGraceMs?: number;
}

export interface ReviewPromptInput {
  parts: string[];
  currentMemory: string;
  currentUser: string;
  currentProject: string | null;
  currentFailures?: string;
}

const REVIEW_FAILURE_MAX_CHARS = 2_000;

function formatExistingFailures(entries: string[]): string {
  const selected: string[] = [];
  let remaining = REVIEW_FAILURE_MAX_CHARS;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (!entry || scanContent(entry)) continue;
    const length = entry.length + (selected.length > 0 ? ENTRY_DELIMITER.length : 0);
    if (length > remaining) continue;
    selected.push(entry);
    remaining -= length;
  }
  return selected.join(ENTRY_DELIMITER);
}

function appendFailureMemory(sections: string[], failures: string | undefined): void {
  if (!failures || scanContent(failures)) return;
  sections.push("", "--- Existing Failure Memories ---", fenceMemoryContext(failures));
}

export function buildSubprocessReviewPrompt(input: ReviewPromptInput): string {
  const reviewPrompt = [
    COMBINED_REVIEW_PROMPT,
    "",
    buildMemoryTargetRoutingGuidance(input.currentProject !== null),
    "",
    "--- Current Memory ---",
    formatStoreExcerptText(input.currentMemory) || "(empty)",
    "",
    "--- Current User Profile ---",
    formatStoreExcerptText(input.currentUser) || "(empty)",
  ];

  if (input.currentProject !== null) {
    reviewPrompt.push(
      "",
      "--- Current Project Memory ---",
      formatStoreExcerptText(input.currentProject) || "(empty)",
    );
  }

  appendFailureMemory(reviewPrompt, input.currentFailures);
  reviewPrompt.push(
    "",
    "--- Conversation to Review ---",
    input.parts.join("\n\n"),
  );

  return reviewPrompt.join("\n");
}

export function buildDirectReviewUserPrompt(input: ReviewPromptInput): string {
  const sections = [
    "--- Current Memory ---",
    formatStoreExcerptText(input.currentMemory) || "(empty)",
    "",
    "--- Current User Profile ---",
    formatStoreExcerptText(input.currentUser) || "(empty)",
  ];

  if (input.currentProject !== null) {
    sections.push(
      "",
      "--- Current Project Memory ---",
      formatStoreExcerptText(input.currentProject) || "(empty)",
    );
  }

  appendFailureMemory(sections, input.currentFailures);
  sections.push(
    "",
    "--- Conversation to Review ---",
    input.parts.join("\n\n"),
    "",
    DIRECT_OPERATIONS_REMINDER,
  );

  return sections.join("\n");
}

function shouldNotifyDirect(result: DirectReviewResult): boolean {
  return result.ok && result.appliedCount > 0;
}

function shouldNotifySubprocess(stdout: string | undefined): boolean {
  const output = stdout?.trim();
  return !!output && !output.toLowerCase().includes("nothing to save");
}

function diagnosticDetail(value: unknown): string {
  const detail = value instanceof Error ? value.message : String(value ?? "").trim();
  return detail.replace(/\s+/g, " ").slice(0, 300);
}

/** Shutdown wait only. Review still uses its own configured completion
 * timeout; 1s covers abort listener + cancel-file write without hanging Pi's
 * awaited session_shutdown. */
const SESSION_REVIEW_SHUTDOWN_GRACE_MS = 1000;

async function runSubprocessReview(
  pi: ExtensionAPI,
  prompt: string,
  config: MemoryConfig,
  execChild: typeof execChildPrompt,
  ctx: Pick<ExtensionContext, "cwd" | "model">,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ code: number; stdout?: string; stderr?: string }> {
  return execChild(pi, prompt, config, {
    cwd: ctx.cwd,
    model: resolveChildPiModel(ctx.model),
    // Session-scoped signal only. The turn signal belongs to the interactive
    // agent run; forwarding it cancels unrelated review on a later user abort.
    signal,
    timeoutMs,
  });
}

export function setupBackgroundReview(
  pi: ExtensionAPI,
  store: MemoryStore,
  projectStore: ProjectStoreRef,
  config: MemoryConfig,
  options: BackgroundReviewOptions = {},
): void {
  const dbManager = options.dbManager ?? null;
  const projectName = options.projectName ?? null;
  const runDirectReview = options.deps?.runDirectReview ?? runDirectMemoryCompletion;
  const execChild = options.deps?.execChildPrompt ?? execChildPrompt;
  const onReviewStarted = options.deps?.onReviewStarted;
  const onReviewSettled = options.deps?.onReviewSettled;
  const shutdownGraceMs = options.deps?.shutdownGraceMs ?? SESSION_REVIEW_SHUTDOWN_GRACE_MS;

  let turnsSinceReview = 0;
  let toolCallsSinceReview = 0;
  let userTurnCount = 0;
  let reviewActive = false;
  const owner = makeTaskOwner();
  const sessionAbort = new AbortController();
  let shutdownPromise: Promise<void> | undefined;

  const sessionCancelled = () => sessionAbort.signal.aborted;

  const runReview = Effect.fn("backgroundReview.run")(function* (ctx: ExtensionContext) {
    if (sessionCancelled()) return;
    // One budget per completion, shared by both transports.
    const reviewTimeoutMs = resolveReviewCompletionTimeoutMs(config);

    const branch = yield* Effect.result(
      Effect.try({
        try: () => {
          const entries = ctx.sessionManager.getBranch();
          return collectMessageParts(entries, 0, config.userMessageCustomTypes);
        },
        catch: error => error,
      }),
    );
    if (Result.isFailure(branch)) return;
    const allParts = branch.success;
    if (allParts.length < 4) return;

    const ready = yield* Effect.result(
      Effect.tryPromise({
        try: async () => {
          await options.ensureMemoryReady?.(ctx);
        },
        catch: error => error,
      }),
    );
    if (Result.isFailure(ready)) return;
    if (sessionCancelled()) return;

    const parts = applyRecentMessageLimit(allParts, config.reviewRecentMessages);
    const activeProjectStore = resolveProjectStore(projectStore);
    const activeProjectName = resolveProjectName(projectName);
    // Read failures from disk without touching cached entries or the frozen
    // snapshot so failures written by another session or subprocess appear in
    // the review prompt. Fall back to cached entries if the read fails.
    const diskFailures = yield* Effect.result(
      Effect.tryPromise({
        try: () => store.readFailureEntriesForProject(activeProjectName),
        catch: error => error,
      }),
    );
    const failureEntries = Result.isFailure(diskFailures)
      ? store.getFailureEntriesForProject(activeProjectName)
      : diskFailures.success;
    const promptInput: ReviewPromptInput = {
      parts,
      currentMemory: formatStoreExcerpt(store.getMemoryEntries()),
      currentUser: formatStoreExcerpt(store.getUserEntries()),
      currentProject: activeProjectStore ? formatStoreExcerpt(activeProjectStore.getMemoryEntries()) : null,
      currentFailures: formatExistingFailures(failureEntries),
    };
    const subprocessPrompt = buildSubprocessReviewPrompt(promptInput);
    const directPrompt = buildDirectReviewUserPrompt(promptInput);

    const notifyIfSaved = (saved: boolean) => {
      if (sessionCancelled()) return;
      if (saved) {
        ctx.ui.notify("💾 Memory auto-reviewed and updated", "info");
      }
    };

    const notifyTransportFailure = (directFailure: string, subprocessDetail: unknown) => {
      if (sessionCancelled()) return;
      ctx.ui.notify(
        `Memory auto-review failed in both transports. Direct: ${diagnosticDetail(directFailure)}. `
          + `Subprocess: ${diagnosticDetail(subprocessDetail)}. Check the active model/provider or set llmModelOverride.`,
        "warning",
      );
    };

    let directFailure: string | undefined;

    if (usesDirectTransport(config)) {
      const directAttempt = yield* Effect.result(
        Effect.tryPromise({
          try: () => runDirectReview(
            ctx,
            store,
            activeProjectStore,
            {
              userPrompt: directPrompt,
              systemPrompt: [
                DIRECT_REVIEW_SYSTEM_PROMPT,
                "",
                buildMemoryTargetRoutingGuidance(activeProjectStore !== null),
              ].join("\n"),
              config,
              timeoutMs: reviewTimeoutMs,
              signal: sessionAbort.signal,
            },
            dbManager,
            activeProjectName,
          ),
          catch: error => error,
        }),
      );

      if (sessionCancelled()) return;

      if (Result.isFailure(directAttempt)) {
        directFailure = diagnosticDetail(directAttempt.failure);
      } else {
        const directResult = directAttempt.success;
        if (directResult.ok) {
          notifyIfSaved(shouldNotifyDirect(directResult));
          return;
        }
        if (directResult.fallbackReason === "empty" || directResult.fallbackReason === "aborted") {
          return;
        }
        directFailure = [
          directResult.fallbackReason ?? "failed",
          directResult.error,
        ].filter(Boolean).join(": ");
      }
    }

    if (sessionCancelled()) return;

    const subprocessAttempt = yield* Effect.result(
      Effect.tryPromise({
        try: () => runSubprocessReview(
          pi,
          subprocessPrompt,
          config,
          execChild,
          ctx,
          sessionAbort.signal,
          reviewTimeoutMs,
        ),
        catch: error => error,
      }),
    );

    if (Result.isFailure(subprocessAttempt)) {
      if (directFailure) {
        notifyTransportFailure(directFailure, subprocessAttempt.failure);
      }
      return;
    }

    if (sessionCancelled()) return;

    const subprocessResult = subprocessAttempt.success;
    if (subprocessResult.code === 0) {
      notifyIfSaved(shouldNotifySubprocess(subprocessResult.stdout));
    } else if (directFailure) {
      const subprocessDetail = cleanChildStderr(subprocessResult.stderr) || subprocessResult.stdout?.trim()
        || `exit code ${subprocessResult.code}`;
      notifyTransportFailure(directFailure, subprocessDetail);
    }
  });

  const runShutdown = Effect.fn("backgroundReview.shutdown")(function* () {
    sessionAbort.abort();
    yield* Effect.promise(() => owner.drain(shutdownGraceMs));
    yield* Effect.promise(() => owner.close());
  });

  const shutdownReview = (): Promise<void> => {
    shutdownPromise ??= runAbortable(runShutdown());
    return shutdownPromise;
  };

  pi.on("session_shutdown", () => shutdownReview());

  pi.on("message_end", async (event, _ctx) => {
    const message = projectUserMessage(event.message, config.userMessageCustomTypes);
    if (message) {
      userTurnCount++;
    }
  });

  pi.on("turn_end", async (event, ctx) => {
    turnsSinceReview++;
    if (!config.reviewEnabled) return;
    if (sessionCancelled()) return;
    if (reviewActive) return;

    try {
      const msg = event.message;
      if (msg?.role === "assistant") {
        const content = msg?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block && typeof block === "object" && block.type === "toolCall") {
              toolCallsSinceReview++;
            }
          }
        }
      }
    } catch {
      // If we can't count tool calls, fall back to turn-based only
    }

    const turnThresholdMet = turnsSinceReview >= config.nudgeInterval;
    const toolCallThresholdMet = toolCallsSinceReview >= config.nudgeToolCalls;

    if (!turnThresholdMet && !toolCallThresholdMet) return;
    if (userTurnCount < 3) return;
    if (sessionCancelled()) return;

    turnsSinceReview = 0;
    toolCallsSinceReview = 0;

    // Occupy the in-flight slot before runReview's synchronous preamble so a
    // nested turn_end cannot start a second review.
    reviewActive = true;
    onReviewStarted?.();
    owner.fork(
      runReview(ctx).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            reviewActive = false;
            onReviewSettled?.();
          }),
        ),
      ),
    );
  });
}
