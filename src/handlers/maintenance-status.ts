/**
 * `/memory-maintenance` — inspect local automatic maintenance and pause or
 * resume it for this session only.
 *
 * The status module is deliberately storage-free. It renders sanitized owner
 * callbacks (`MaintenanceProgress`) and, after activation, merges shared owner
 * records through an injected `readRemote` reader. It never opens a database,
 * never exposes raw errors, and never tries to control another session's work.
 *
 * Pause and resume only flip an in-memory gate in this module and call the
 * owner-supplied callbacks on state transitions. A cold pause therefore sets
 * the gate without touching storage, and a second pause is a no-op.
 */

import * as Effect from "effect/Effect";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MaintenanceProgress } from "../maintenance.ts";
import { makeTaskOwner, type TaskOwner } from "../effect/boundary.ts";
import { withTimeSeams, type TimeSeams } from "../effect/clock.ts";

export const MAINTENANCE_STATUS_SLOT = "memory-maintenance";

const AUTO_KEYS = ["history", "memory", "user", "failure", "project"] as const;
const MANUAL_KEY = "manual";
const ALL_KEYS = [...AUTO_KEYS, MANUAL_KEY] as const;

export type MaintenanceStatusKey = (typeof ALL_KEYS)[number];

const PHASES: Record<string, true> = {
  discovering: true,
  indexing: true,
  consolidating: true,
  paused: true,
  failed: true,
  complete: true,
  recovering: true,
  idle: true,
};

const REASONS: Record<string, true> = {
  deadline: true,
  provider: true,
  storage: true,
  cancelled: true,
  invalid: true,
  unknown: true,
  "no-progress": true,
};

const REASON_LABELS: Record<NonNullable<MaintenanceProgress["reason"]>, string> = {
  deadline: "deadline",
  provider: "provider",
  storage: "storage",
  cancelled: "cancelled",
  invalid: "invalid",
  unknown: "unknown",
  "no-progress": "no progress",
};

export interface RemoteMaintenanceEntry {
  key: MaintenanceStatusKey;
  progress: MaintenanceProgress;
}

export interface MaintenanceStatusOptions {
  pause: () => void;
  resume: () => void;
  /**
   * Read shared owner records for other sessions. Only called when `isActive`
   * says storage is initialized, so cold status/pause/resume never touch it.
   * Entries must already be validated for lease freshness/generation by the
   * owner reader; extra fields are discarded here.
   */
  readRemote?: () => readonly RemoteMaintenanceEntry[] | null | undefined | Promise<readonly RemoteMaintenanceEntry[] | null | undefined>;
  /** Whether shared storage is initialized enough to query owner records. */
  isActive?: () => boolean;
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  /** Coalescing window for status-line updates; defaults to 200 ms. */
  coalesceMs?: number;
}

export interface MaintenanceStatus {
  report(key: string, progress: MaintenanceProgress): void;
  bind(ctx: ExtensionContext): void;
  close(): void;
  readonly paused: boolean;
}

export interface MaintenanceViewEntry {
  key: MaintenanceStatusKey;
  local?: MaintenanceProgress;
  remote?: MaintenanceProgress;
}

export interface MaintenanceView {
  paused: boolean;
  entries: MaintenanceViewEntry[];
  remoteFailed: boolean;
}

const DEFAULT_COALESCE_MS = 200;

function isKey(value: string): value is MaintenanceStatusKey {
  return (ALL_KEYS as readonly string[]).includes(value);
}

function toCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER);
}

/**
 * Keep only the fixed phase, safe counters, reason category and remote flag.
 * Unknown fields (including any raw error, prompt or credential accidentally
 * attached by a caller) are dropped; an unrecognized reason maps to "unknown".
 */
export function sanitizeMaintenanceProgress(value: unknown, forceRemote = false): MaintenanceProgress | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const phase = raw.phase;
  if (typeof phase !== "string" || !Object.hasOwn(PHASES, phase)) return null;

  const done = toCount(raw.done) ?? 0;
  const result: MaintenanceProgress = { phase: phase as MaintenanceProgress["phase"], done };

  if (raw.total !== undefined) {
    const total = toCount(raw.total);
    if (total !== undefined) result.total = total;
  }

  if (raw.reason !== undefined && raw.reason !== null) {
    result.reason = typeof raw.reason === "string" && Object.hasOwn(REASONS, raw.reason)
      ? raw.reason as NonNullable<MaintenanceProgress["reason"]>
      : "unknown";
  }

  if (forceRemote) result.remote = true;
  else if (raw.remote === true) result.remote = true;
  else if (raw.remote === false) result.remote = false;

  return result;
}

function isPartialHistoryCoverage(key: MaintenanceStatusKey, progress: MaintenanceProgress): boolean {
  if (key !== "history") return false;
  if (progress.phase === "idle" || progress.phase === "recovering") return false;
  if (progress.phase === "complete") {
    return progress.total !== undefined && progress.done < progress.total;
  }
  return progress.total === undefined || progress.done < progress.total;
}

/** Sanitized one-line description of a progress snapshot (no labels). */
export function describeMaintenanceProgress(key: string, progress: MaintenanceProgress): string {
  if (progress.phase === "idle") return "inactive";
  const count = progress.total !== undefined ? `${progress.done}/${progress.total}` : String(progress.done);
  const extras: string[] = [];
  if (isPartialHistoryCoverage(key as MaintenanceStatusKey, progress)) extras.push("partial coverage");
  if (progress.reason) extras.push(`reason: ${REASON_LABELS[progress.reason]}`);
  return [`${progress.phase} ${count}`, ...extras].join(" · ");
}

/** Full `/memory-maintenance` report. */
export function formatMaintenanceReport(view: MaintenanceView): string {
  const lines: string[] = [];
  lines.push("");
  lines.push("Memory maintenance");
  lines.push("");
  lines.push(view.paused
    ? "  State: paused for this session (automatic work only)"
    : "  State: active (automatic work allowed)");
  lines.push("  Pause and resume affect automatic work in this session only; other Pi processes continue.");
  if (view.remoteFailed) {
    lines.push("  Other sessions: unknown (shared progress unavailable)");
  }
  lines.push("");

  for (const entry of view.entries) {
    if (entry.key === MANUAL_KEY) {
      if (entry.local) {
        lines.push(`  manual import: ${describeMaintenanceProgress(entry.key, entry.local)} (explicit; pause does not stop it)`);
      }
      continue;
    }
    let shown = false;
    if (entry.local) {
      lines.push(`  ${entry.key} (this session): ${describeMaintenanceProgress(entry.key, entry.local)}`);
      shown = true;
    }
    if (entry.remote) {
      lines.push(`  ${entry.key} (other session): ${describeMaintenanceProgress(entry.key, entry.remote)}`);
      shown = true;
    }
    if (!shown) {
      lines.push(view.remoteFailed
        ? `  ${entry.key}: unknown (shared status unavailable)`
        : `  ${entry.key}: inactive`);
    }
  }

  lines.push("");
  lines.push("  /memory-maintenance [status | pause | resume]");
  lines.push("");
  return lines.join("\n");
}

function isRunning(progress: MaintenanceProgress): boolean {
  return progress.phase === "discovering" || progress.phase === "indexing" || progress.phase === "consolidating";
}

// The prompt belongs to active local work only. Keep outcomes for the command.
function formatStatusLine(view: MaintenanceView): string | undefined {
  const parts: string[] = [];
  for (const { key, local } of view.entries) {
    if (!local || !isRunning(local) || (view.paused && key !== MANUAL_KEY)) continue;
    parts.push(`${key === MANUAL_KEY ? "manual import" : key} ${describeMaintenanceProgress(key, local)}`);
  }
  return parts.length ? `Maintenance: ${parts.join(" · ")}` : undefined;
}

function viewHasFailure(view: MaintenanceView): boolean {
  return view.entries.some((entry) => entry.local?.phase === "failed" || entry.remote?.phase === "failed");
}

const USAGE_MESSAGE = [
  "Maintenance usage:",
  "  /memory-maintenance [status]",
  "  /memory-maintenance pause",
  "  /memory-maintenance resume",
  "",
  "Pause and resume affect automatic history and consolidation work in this session only;",
  "other Pi processes continue, and explicit imports and live indexing are not paused.",
].join("\n");

function safeNotify(ctx: Pick<ExtensionContext, "ui"> | undefined, message: string, severity: "info" | "warning" | "error"): boolean {
  if (!ctx) return false;
  try {
    const ui = ctx.ui;
    const notify = ui?.notify;
    if (typeof notify === "function") {
      notify.call(ui, message, severity);
      return true;
    }
  } catch {
    // A failing UI must never affect maintenance or throw from a command.
  }
  return false;
}

function sessionIdentity(ctx: ExtensionContext | undefined): string | undefined {
  try {
    const manager = ctx?.sessionManager;
    const getter = manager?.getSessionId;
    if (typeof getter === "function") {
      const id = getter.call(manager);
      return typeof id === "string" && id.length > 0 ? id : undefined;
    }
  } catch {
    // Contexts in tests and early lifecycle may not expose a session id.
  }
  return undefined;
}

/**
 * Create the maintenance status controller and register `/memory-maintenance`.
 * Registration happens on the extension API, outside any initialization guard.
 */
export function createMaintenanceStatus(
  pi: Pick<ExtensionAPI, "registerCommand">,
  options: MaintenanceStatusOptions,
): MaintenanceStatus {
  const pauseOwner = options.pause;
  const resumeOwner = options.resume;
  const readRemote = options.readRemote;
  const isActive = options.isActive;
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  const timeSeams: TimeSeams = {
    ...(options.setTimeoutFn ? { setTimeoutFn: options.setTimeoutFn } : {}),
    ...(options.clearTimeoutFn ? { clearTimeoutFn: options.clearTimeoutFn } : {}),
  };

  let paused = false;
  let closed = false;
  let generation = 0;
  let boundCtx: ExtensionContext | undefined;
  let statusLineUnavailable = false;
  let displaySession: { owner: TaskOwner; generation: number; pending: boolean } | null = null;
  let lastStatusLine: string | undefined;
  let lastHeadlessText: string | undefined;
  const localProgress = new Map<MaintenanceStatusKey, MaintenanceProgress>();

  function disposeDisplaySession(): void {
    const session = displaySession;
    displaySession = null;
    if (!session) return;
    // Interrupts any pending display timer; the generation check also fences
    // a timer that has already woken.
    session.owner.close().catch(() => undefined);
  }

  function clearStatusLine(ctx: ExtensionContext | undefined): void {
    const ui = ctx?.ui;
    if (!ui || typeof ui.setStatus !== "function") return;
    try {
      ui.setStatus(MAINTENANCE_STATUS_SLOT, undefined);
    } catch {
      // Missing or failing UI must not throw during teardown.
    }
  }

  function buildView(remote?: { ok: boolean; entries: Map<MaintenanceStatusKey, MaintenanceProgress> }): MaintenanceView {
    const entries: MaintenanceViewEntry[] = [];
    const hasManual = localProgress.has(MANUAL_KEY);
    const keys: MaintenanceStatusKey[] = hasManual ? [...AUTO_KEYS, MANUAL_KEY] : [...AUTO_KEYS];

    for (const key of keys) {
      const stored = localProgress.get(key);
      if (key === MANUAL_KEY) {
        entries.push({ key, ...(stored ? { local: stored } : {}) });
        continue;
      }

      const local = stored && stored.remote !== true ? stored : undefined;
      let remoteEntry: MaintenanceProgress | undefined;
      if (remote?.ok) {
        remoteEntry = remote.entries.get(key);
      } else if (!remote) {
        remoteEntry = stored?.remote === true ? stored : undefined;
      }

      const viewEntry: MaintenanceViewEntry = { key };
      if (local) viewEntry.local = local;
      if (remoteEntry) viewEntry.remote = remoteEntry;
      entries.push(viewEntry);
    }

    return { paused, entries, remoteFailed: remote ? !remote.ok : false };
  }

  function renderDisplay(targetGeneration: number, allowHeadlessNotify = true): void {
    if (closed || targetGeneration !== generation || !boundCtx) return;
    const ctx = boundCtx;
    const view = buildView();
    const text = formatStatusLine(view);
    const ui = ctx.ui;
    const canUseStatusLine = !statusLineUnavailable
      && ctx.hasUI !== false
      && typeof ui?.setStatus === "function";

    if (canUseStatusLine) {
      if (text === undefined) {
        if (lastStatusLine !== undefined) clearStatusLine(ctx);
        lastStatusLine = undefined;
        return;
      }
      if (text === lastStatusLine) return;
      try {
        ui.setStatus(MAINTENANCE_STATUS_SLOT, text);
        lastStatusLine = text;
        return;
      } catch {
        statusLineUnavailable = true;
      }
    }

    // A missing status line must not turn every progress update into a chat message.
    if (!text) lastHeadlessText = undefined;
    else if (allowHeadlessNotify && !lastHeadlessText) {
      lastHeadlessText = text;
      safeNotify(ctx, text, "info");
    }
  }

  function scheduleDisplay(): void {
    if (closed || !boundCtx || !displaySession || displaySession.pending) return;
    const session = displaySession;
    session.pending = true;
    const targetGeneration = generation;
    const waitMs = Math.max(0, coalesceMs);
    session.owner.fork(
      withTimeSeams(
        Effect.gen(function* () {
          yield* Effect.sleep(waitMs);
          yield* Effect.sync(() => {
            session.pending = false;
            if (displaySession === session) renderDisplay(targetGeneration);
          });
        }),
        timeSeams,
      ),
    );
  }

  function flushDisplayNow(): void {
    // Immediate lifecycle/command updates use the status line only; the
    // command notification and coalesced progress timer cover headless modes.
    renderDisplay(generation, false);
  }

  function report(key: string, progress: MaintenanceProgress): void {
    if (closed) return;
    if (!isKey(key)) return;
    const safe = sanitizeMaintenanceProgress(progress);
    if (!safe) return;

    // An explicit idle reset discards earlier progress for that resource
    // (for example a project store that is no longer bound).
    if (safe.phase === "idle" && safe.done === 0) {
      localProgress.delete(key);
    } else {
      localProgress.set(key, safe);
    }
    if (safe.remote || !isRunning(safe)) flushDisplayNow();
    else scheduleDisplay();
  }

  function bind(ctx: ExtensionContext): void {
    if (closed || !ctx) return;
    const previous = boundCtx;
    let replacement = false;

    if (previous && previous !== ctx) {
      const previousId = sessionIdentity(previous);
      const nextId = sessionIdentity(ctx);
      replacement = previousId === undefined || nextId === undefined || previousId !== nextId;
      generation++;
      disposeDisplaySession();
      clearStatusLine(previous);
      if (replacement) {
        localProgress.clear();
        paused = false;
      }
    }

    boundCtx = ctx;
    generation++;
    disposeDisplaySession();
    displaySession = { owner: makeTaskOwner(), generation, pending: false };
    statusLineUnavailable = false;
    lastStatusLine = undefined;
    lastHeadlessText = undefined;
    flushDisplayNow();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    generation++;
    disposeDisplaySession();
    const previous = boundCtx;
    boundCtx = undefined;
    clearStatusLine(previous);
    localProgress.clear();
    lastStatusLine = undefined;
    lastHeadlessText = undefined;
  }

  function effectiveActive(): boolean {
    if (!isActive) return true;
    try {
      return Boolean(isActive());
    } catch {
      // If activation cannot be established, never touch shared storage.
      return false;
    }
  }

  async function readRemoteEntries(): Promise<{ ok: boolean; entries: Map<MaintenanceStatusKey, MaintenanceProgress> }> {
    const entries = new Map<MaintenanceStatusKey, MaintenanceProgress>();
    if (!readRemote) return { ok: true, entries };
    try {
      const raw = await readRemote();
      if (raw === null || raw === undefined) return { ok: true, entries };
      if (!Array.isArray(raw)) return { ok: false, entries };
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        if (!("key" in item) || !("progress" in item)) continue;
        const key = item.key;
        if (typeof key !== "string" || !isKey(key)) continue;
        const safe = sanitizeMaintenanceProgress(item.progress, true);
        if (!safe) continue;
        entries.set(key, safe);
      }
      return { ok: true, entries };
    } catch {
      // A failed shared read leaves remote progress unknown, never complete.
      return { ok: false, entries };
    }
  }

  function applyPause(ctx: ExtensionContext): void {
    if (paused) {
      safeNotify(ctx, "Maintenance is already paused for this session (automatic work only).", "info");
      return;
    }
    paused = true;
    for (const [key, progress] of localProgress) {
      if (key !== MANUAL_KEY && !progress.remote && isRunning(progress)) {
        localProgress.set(key, { ...progress, phase: "paused" });
      }
    }
    try {
      pauseOwner();
    } catch {
      // Owner callback failures must not break the command or hide the gate.
    }
    flushDisplayNow();
    safeNotify(
      ctx,
      "Maintenance paused for this session. Automatic batches stop; live indexing and explicit commands continue.",
      "info",
    );
  }

  function applyResume(ctx: ExtensionContext): void {
    if (!paused) {
      safeNotify(ctx, "Maintenance is already active for this session.", "info");
      return;
    }
    paused = false;
    for (const [key, progress] of localProgress) {
      if (key !== MANUAL_KEY && !progress.remote && progress.phase === "paused") localProgress.delete(key);
    }
    try {
      resumeOwner();
    } catch {
      // Owner callback failures must not break the command or hide the state.
    }
    flushDisplayNow();
    safeNotify(
      ctx,
      "Maintenance resumed for this session. Eligible automatic work may start again.",
      "info",
    );
  }

  async function showStatus(commandCtx: ExtensionContext): Promise<void> {
    if (closed) return;
    const startedGeneration = generation;
    let remote: { ok: boolean; entries: Map<MaintenanceStatusKey, MaintenanceProgress> } | undefined;
    if (readRemote && effectiveActive()) {
      remote = await readRemoteEntries();
      // Shutdown or session replacement during the shared read: drop the
      // stale result instead of presenting it to the old or new session.
      if (closed || generation !== startedGeneration) return;
    }
    if (closed || generation !== startedGeneration) return;
    const view = buildView(remote);
    safeNotify(commandCtx, formatMaintenanceReport(view), viewHasFailure(view) ? "warning" : "info");
  }

  if (typeof pi?.registerCommand === "function") {
    pi.registerCommand("memory-maintenance", {
      description: "Inspect maintenance progress and pause or resume automatic work for this session only",
      getArgumentCompletions: (prefix: string) => {
        const trimmed = prefix.trimStart();
        if (trimmed.includes(" ")) return null;
        return ["status", "pause", "resume"]
          .filter((name) => name.startsWith(trimmed))
          .map((name) => ({ value: name, label: name }));
      },
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        try {
          const input = (args ?? "").trim();
          const [head, ...rest] = input.split(/\s+/);
          const action = head?.toLowerCase();
          const noExtra = rest.length === 0 || (rest.length === 1 && rest[0] === "");

          if (input === "" || (action === "status" && noExtra)) {
            await showStatus(ctx);
            return;
          }
          if (action === "pause" && noExtra) {
            applyPause(ctx);
            return;
          }
          if (action === "resume" && noExtra) {
            applyResume(ctx);
            return;
          }
          safeNotify(ctx, USAGE_MESSAGE, "warning");
        } catch {
          // The command must not throw UI/owner errors back into Pi.
          safeNotify(ctx, USAGE_MESSAGE, "warning");
        }
      },
    });
  }

  return {
    report,
    bind,
    close,
    get paused() {
      return paused;
    },
  };
}
