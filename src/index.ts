/**
 * Pi Hermes Memory Extension
 *
 * Brings Hermes-style persistent memory and a learning loop to any Pi user.
 * After `pi install`, users get:
 *
 * 1. Persistent Memory — MEMORY.md + USER.md that survive across sessions
 * 2. Background Learning Loop — auto-saves notable facts every N turns
 * 3. Session-End Flush — saves memories before compaction/shutdown
 * 4. Auto-Consolidation — merges memory when full instead of erroring
 * 5. Correction Detection — immediate save on user corrections
 * 6. Procedural Skills — SKILL.md files for reusable procedures
 * 7. Tool-Call-Aware Nudge — review triggers on tool call count too
 * 8. /memory-insights — shows what's stored
 * 9. /memory-skills — lists procedural skills
 * 10. /memory-consolidate — manual consolidation trigger
 * 11. /memory-interview — onboarding interview to pre-fill user profile
 * 12. /memory-switch-project — list project memories
 * 13. Context Fencing — <memory-context> tags prevent injection through stored memory
 * 14. Memory Aging — entry timestamps guide consolidation
 */

import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProjectSkillsLocation } from "./types.ts";
import { MemoryStore } from "./store/memory-store.ts";
import { AtomicLockCoordinator } from "./store/atomic-lock-coordinator.ts";
import * as Effect from "effect/Effect";
import { makeTaskOwner, runAbortable } from "./effect/boundary.ts";
import { SkillStore } from "./store/skill-store.ts";
import { DatabaseManager, DATABASE_CLOSED_MESSAGE } from "./store/db.ts";
import { indexSessionFromFileAsync, pruneEphemeralReviewSessions, pruneOldSessions, retentionCutoffMs } from "./store/session-indexer.ts";
import { runRecoveryMaintenance } from "./store/recovery-maintenance.ts";
import { closeSessionBackfill, scheduleSessionBackfill, waitForSessionBackfill, SESSION_BACKFILL_SHUTDOWN_TIMEOUT_MS, type SessionBackfillState } from "./handlers/session-backfill.ts";
import { createMaintenanceStatus, type RemoteMaintenanceEntry } from "./handlers/maintenance-status.ts";
import type { ReportProgress } from "./maintenance.ts";
import { readActiveSessionHistoryProgress } from "./store/session-history-owner.ts";
import { readAutomaticConsolidationProgress } from "./store/consolidation-state.ts";
import { scheduleLiveSessionIndex, waitForLiveSessionIndex, closeLiveSessionIndex, reportLiveSessionIndexError, SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS, type SessionLiveIndexState } from "./handlers/session-live-index.ts";
import { registerMemoryTool } from "./tools/memory-tool.ts";
import { registerSkillTool } from "./tools/skill-tool.ts";
import { registerSessionSearchTool } from "./tools/session-search-tool.ts";
import { registerMemorySearchTool } from "./tools/memory-search-tool.ts";
import { setupBackgroundReview } from "./handlers/background-review.ts";
import { setupSessionFlush } from "./handlers/session-flush.ts";
import { registerInsightsCommand } from "./handlers/insights.ts";
import { triggerConsolidation, registerConsolidateCommand } from "./handlers/auto-consolidate.ts";
import { runAutomaticSweep } from "./handlers/consolidation-sweep.ts";
import { setupCorrectionDetector } from "./handlers/correction-detector.ts";
import { registerSkillsCommand } from "./handlers/skills-command.ts";
import { registerInterviewCommand } from "./handlers/interview.ts";
import { registerSwitchProjectCommand } from "./handlers/switch-project.ts";
import { registerIndexSessionsCommand } from "./handlers/index-sessions.ts";
import { registerLearnMemoryCommand } from "./handlers/learn-memory.ts";
import { migrateThenSyncMarkdownMemories, registerSyncMarkdownMemoriesCommand } from "./handlers/sync-markdown-memories.ts";
import { registerPreviewContextCommand } from "./handlers/preview-context.ts";
import { registerReconcileMemoryCommand } from "./handlers/reconcile-memory.ts";
import { registerStandingPinCommand } from "./handlers/standing-pin.ts";
import { canRunMemoryChild, isMemoryChildProcess } from "./handlers/pi-child-process.ts";
import { StandingInstructions } from "./store/standing-instructions.ts";
import { STANDING_FILE } from "./constants.ts";
import { loadConfig } from "./config.ts";
import { shouldWarnAutoConsolidationFailure } from "./auto-consolidation-warning.ts";
import { detectProject, detectProjectSkills } from "./project.ts";
import { buildPromptContext } from "./prompt-context.ts";
import { migrateLegacyProjectMemoryDirs } from "./project-memory-migration.ts";
import { AGENT_ROOT } from "./paths.ts";
import { isDatabaseMigrationPending } from "./extension-root-migration.ts";
import { measureLifecycle, measureLifecycleSync } from "./lifecycle-timing.ts";
import { createMemoryInitializer, withMemoryInitialization, type EnsureMemoryReady } from "./memory-initialization.ts";

/**
 * Whether Pi has trusted the current project.
 *
 * The probe exists on every supported SDK (`ExtensionContext.isProjectTrusted`),
 * so a missing one is treated as *untrusted*: a trust check must not fail open.
 */
function isProjectTrusted(ctx: unknown): boolean {
  const probe = (ctx as { isProjectTrusted?: unknown } | undefined)?.isProjectTrusted;
  return typeof probe === "function" ? Boolean((probe as () => boolean).call(ctx)) : false;
}

/**
 * Resolve the project skill roots and the paths this extension contributes to Pi.
 *
 * In "repo" mode the write root is `<worktreeTop>/.agents/skills` — a location
 * Pi discovers by itself from the cwd and its ancestors up to the git root, and
 * that makes Pi ask for trust from any subfolder. Because Pi owns discovery and
 * trust for that directory, this function contributes nothing for it: an
 * untrusted project must not see repository skills through us, and Pi's own
 * discovery already handles the trusted case.
 *
 * `trusted` is `ctx.isProjectTrusted()`. It gates the repo root for both writes
 * and reads: while the project is untrusted the store neither writes nor scans
 * that root, so repository skills cannot reach the model through `skill_manage`
 * view/list or `/skills` either. What is *contributed* to Pi never depends on
 * trust — that is Pi's call, not ours.
 */
export function resolveProjectSkillDiscovery(
  skillStore: SkillStore,
  projectsMemoryDir: string | undefined,
  cwd?: string,
  location: ProjectSkillsLocation = "home",
  trusted = false,
): { skillPaths: string[] } {
  const detected = detectProjectSkills(projectsMemoryDir, cwd);

  // Ordered project roots: the write root first (its copy wins on a same-slug
  // conflict), then any read-only fallbacks. In "repo" mode new project skills
  // land in `<worktreeTop>/.agents/skills` (committable/team-shared) while the
  // home store stays readable so skills written before the switch keep working.
  const repoSkillsDir = location === "repo" ? detected.repoSkillsDir : null;
  const projectRoots: string[] = [];
  if (repoSkillsDir) projectRoots.push(repoSkillsDir);
  if (detected.skillsDir) projectRoots.push(detected.skillsDir);
  const writeDir = projectRoots[0] ?? null;
  const readDirs = projectRoots.slice(1);

  // Name the roots in skill-store conflict messages so a repo copy is
  // distinguishable from a home-store copy of the same slug.
  const rootLabels: Record<string, string> = {};
  if (repoSkillsDir) rootLabels[path.resolve(repoSkillsDir)] = "the repo's .agents/skills root";
  if (detected.skillsDir) rootLabels[path.resolve(detected.skillsDir)] = "the home projects-memory store";

  skillStore.setProjectContext(detected.name, writeDir, readDirs, {
    rootLabels,
    // Created on first create instead of at session start: an empty
    // `.agents/skills` only makes Pi ask to trust a project with nothing in it.
    createWriteRootOnStart: !repoSkillsDir,
    repoWriteRoot: repoSkillsDir && detected.worktreeTop
      ? { boundary: detected.worktreeTop, trusted }
      : null,
  });

  // Pi auto-discovers its own `~/.pi/agent/skills/`, but this extension keeps
  // its generated skills in a directory of its own so users can audit, wipe, or
  // ignore them without touching skills they installed themselves (#126). Both
  // of ours must therefore be contributed here.
  const skillPaths = [skillStore.getGlobalSkillsDir()];
  if (detected.skillsDir) skillPaths.push(detected.skillsDir);
  return { skillPaths };
}

export function registerProjectSkillDiscoveryHandler(
  pi: Pick<ExtensionAPI, "on">,
  skillStore: SkillStore,
  projectsMemoryDir: string | undefined,
  location: ProjectSkillsLocation = "home",
): void {
  pi.on("resources_discover", async (event, ctx) => {
    return resolveProjectSkillDiscovery(
      skillStore,
      projectsMemoryDir,
      (event as { cwd?: string }).cwd,
      location,
      isProjectTrusted(ctx),
    );
  });
}

export default function (pi: ExtensionAPI) {
  const config = loadConfig();
  const lazy = config.lazyInitialization === true && config.memoryMode === "policy-only";
  let sessionContext: ExtensionContext | undefined;

  const agentRoot = AGENT_ROOT;
  const legacyGlobalDir = path.join(agentRoot, "memory");
  const defaultGlobalDir = path.join(agentRoot, "pi-hermes-memory");

  const configuredMemoryDir = config.memoryDir?.trim();
  const pointsToLegacyMemoryDir = configuredMemoryDir
    ? path.resolve(configuredMemoryDir) === path.resolve(legacyGlobalDir)
    : false;

  const globalDir = !configuredMemoryDir || pointsToLegacyMemoryDir
    ? defaultGlobalDir
    : configuredMemoryDir;

  const shouldMigrateExtensionRoot = !configuredMemoryDir || pointsToLegacyMemoryDir;
  let persistenceInitialized = false;

  const store = new MemoryStore({ ...config, memoryDir: globalDir });
  const sweeps = makeTaskOwner();
  const manualImport = new AbortController();
  let automatic = new AbortController();
  let projectLifetime: AbortController | undefined;
  let historyIncomplete = true;
  const reportHistory: ReportProgress = progress => {
    historyIncomplete = progress.phase !== "complete";
    maintenance.report("history", progress);
  };
  const maintenance = createMaintenanceStatus(pi, {
    isActive: () => persistenceInitialized && !databaseClosed && !backfillState.closed,
    async readRemote() {
      const activeProject = projectStore;
      const keys = ["memory", "user", "failure", "project"] as const;
      const entries: RemoteMaintenanceEntry[] = [];
      const history = readActiveSessionHistoryProgress(dbManager);
      if (history) entries.push({ key: "history", progress: history });
      const snapshots = await Promise.all(keys.map(key => {
        const source = key === "project" ? activeProject : store;
        return source && readAutomaticConsolidationProgress(dbManager, source, key);
      }));
      for (const [index, progress] of snapshots.entries()) {
        const key = keys[index];
        if (progress?.remote && (key !== "project" || projectStore === activeProject)) entries.push({ key, progress });
      }
      return entries;
    },
    pause() {
      automatic.abort();
    },
    resume() {
      if (!automatic.signal.aborted || databaseClosed || backfillState.closed) return;
      automatic = new AbortController();
      if (!persistenceInitialized) return;
      scheduleSweep(store);
      if (projectStore) scheduleSweep(projectStore);
      if (!historyIncomplete) return;
      // A fast pause/resume can arrive while the old owner is releasing its lease.
      const previous = backfillState.promise;
      if (!previous) return scheduleHistory();
      const { signal } = automatic;
      sweeps.fork(Effect.promise(async () => {
        await previous;
        if (!signal.aborted) scheduleHistory();
      }));
    },
  });
  // Writing to stdout behind Pi's renderer can leave text below the editor.
  // Use the transcript for one-off notices and reserve setStatus for live work.
  function notifyMaintenance(message: string, level: "info" | "warning" | "error") {
    if (backfillState.closed) return;
    try {
      const ui = sessionContext?.ui;
      if (ui?.notify) ui.notify(message, level);
      else if (level !== "info" && !sessionContext?.hasUI) console.warn(message);
    } catch { /* A replaced session can no longer accept notifications. */ }
  }
  function scheduleSweep(target: MemoryStore) {
    if (!persistenceInitialized || automatic.signal.aborted || isMemoryChildProcess()) return;
    const projectTarget = target !== store;
    const lifetime = projectTarget ? projectLifetime?.signal : undefined;
    const signal = lifetime ? AbortSignal.any([automatic.signal, lifetime]) : automatic.signal;
    const options = { directCtx: sessionContext ?? null, projectName: projectTarget ? projectName : null, projectTarget };
    sweeps.fork(Effect.tryPromise({
      try: () => runAutomaticSweep(pi, target, config, dbManager, signal, (key, progress) => {
        if (!signal.aborted) maintenance.report(key, progress);
      }, options),
      catch: error => error,
    }).pipe(Effect.map(({ notes, warnings }) => {
      if (signal.aborted) return;
      for (const note of notes) notifyMaintenance(note, "info");
      for (const warning of warnings) notifyMaintenance(warning, "warning");
    })), () => {
      if (signal.aborted) return;
      maintenance.report(projectTarget ? "project" : "memory", { phase: "failed", done: 0, reason: "unknown" });
      if (config.autoConsolidationWarnOnFailure) {
        notifyMaintenance("Automatic consolidation stopped unexpectedly. Check /memory-maintenance.", "warning");
      }
    });
  }
  // Factory may run with no session (Pi public contract). Do not snapshot
  // project identity from process.cwd() here — bind from session_start ctx.cwd
  // and from tool execute ctx.cwd.
  let projectName = "";
  const skillStore = new SkillStore({
    lockBaseDir: agentRoot,
    globalSkillsDir: path.join(globalDir, "skills"),
    piGlobalSkillsDir: path.join(agentRoot, "skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir: path.join(legacyGlobalDir, "skills"),
    migrationSentinelPath: path.join(globalDir, ".skills-migrated-to-extension-storage"),
  });
  const dbManager = new DatabaseManager(globalDir, { userMessageCustomTypes: config.userMessageCustomTypes });
  let databaseClosed = false;
  const backfillState: SessionBackfillState = { inProgress: false, promise: null };
  // Per-session live-index state: closing it at shutdown stops a message_end
  // that lands during teardown from queuing a timer that can only run into the
  // closed database (#313).
  const liveIndexState: SessionLiveIndexState = { inProgress: false, promise: null };
  dbManager.setQuickCheckOnOpen(config.quickCheckOnOpen ?? true);
  // No database may open before first-use migration has completed.
  let databaseMigrationPending = (lazy && shouldMigrateExtensionRoot) || (shouldMigrateExtensionRoot
    && isDatabaseMigrationPending(legacyGlobalDir, globalDir));
  dbManager.setOpenGuard(() => {
    if (databaseClosed) throw new Error(DATABASE_CLOSED_MESSAGE);
    if (databaseMigrationPending) throw new Error("Legacy sessions.db migration is pending");
  });
  const sessionsDir = path.join(agentRoot, "sessions");

  function scheduleHistory() {
    const { signal } = automatic;
    if (signal.aborted || backfillState.closed) return;
    const file = sessionContext?.sessionManager?.getSessionFile?.();
    scheduleSessionBackfill(dbManager, sessionsDir, {
      state: backfillState,
      signal,
      onProgress: progress => {
        if (!signal.aborted) reportHistory(progress);
      },
      notify: notifyMaintenance,
      retentionCutoffMs: retentionCutoffMs(config.sessionRetentionDays),
      retentionDays: config.sessionRetentionDays,
      activeProjectDir: file ? path.basename(path.dirname(file)) : undefined,
      sessionIndexExclude: config.sessionIndexExclude,
    });
  }

  const refreshSkillProjectContext = (cwd?: string, trusted = true) => {
    const resource = resolveProjectSkillDiscovery(skillStore, config.projectsMemoryDir, cwd, config.projectSkillsLocation, trusted);
    return {
      name: skillStore.getProjectName(),
      skillsDir: skillStore.getProjectSkillsDir(),
      resource,
    };
  };

  // Keep project memory available for users upgrading from the old
  // ~/.pi/agent/<project>/ layout. This is non-destructive: legacy folders
  // remain in place while entries are copied/merged into projects-memory/.
  if (!lazy) migrateLegacyProjectMemoryDirs(agentRoot, config.projectsMemoryDir);
  // Project-scoped store: ~/.pi/agent/<projectsMemoryDir>/<project_name>/
  // Bound from session/tool ctx.cwd, never from factory process.cwd().
  const createProjectStore = (projectInfo: ReturnType<typeof detectProject>): MemoryStore | null => {
    if (!projectInfo.memoryDir) return null;
    return new MemoryStore({
      ...config,
      memoryCharLimit: config.projectCharLimit,
      memoryDir: projectInfo.memoryDir,
    });
  };
  let projectMemoryDir: string | null = null;
  let projectStore: MemoryStore | null = null;
  let projectLoad: Promise<void> | undefined;
  const projectStoreRef = () => projectStore;
  const projectNameRef = () => projectName;
  let configureProjectStore: (candidate: MemoryStore | null) => void = () => {};
  let configureMemoryToolProjectStore: (candidate: MemoryStore | null) => void = () => {};
  const bindProjectFromCwd = async (cwd?: string): Promise<void> => {
    if (!cwd) return;
    const nextProject = detectProject(config.projectsMemoryDir, cwd);
    const nextProjectMemoryDir = nextProject.memoryDir ?? null;
    let newlyBound: MemoryStore | null = null;
    if (nextProjectMemoryDir !== projectMemoryDir) {
      if (projectLifetime) {
        projectLifetime.abort();
        maintenance.report("project", { phase: "idle", done: 0 });
      }
      projectLifetime = nextProjectMemoryDir ? new AbortController() : undefined;
      projectMemoryDir = nextProjectMemoryDir;
      projectStore = createProjectStore(nextProject);
      configureProjectStore(projectStore);
      configureMemoryToolProjectStore(projectStore);
      projectLoad = projectStore?.loadFromDisk().catch((error) => {
        projectMemoryDir = null;
        projectStore = null;
        projectName = "";
        projectLoad = undefined;
        throw error;
      });
      newlyBound = projectStore;
    }
    await projectLoad;
    projectName = nextProject.name ?? "";
    if (newlyBound && newlyBound === projectStore) {
      // Same lifecycle boundary as the global store's sweep (#284): once per
      // newly bound project store, off the write path.
      scheduleSweep(newlyBound);
    }
  };
  // Never written by review, consolidation or the correction detector — see
  // store/standing-instructions.ts for why provenance has to be structural.
  const standingStore = config.standingInstructionsEnabled !== false
    ? new StandingInstructions(path.join(globalDir, STANDING_FILE), undefined, undefined,
        shouldMigrateExtensionRoot ? path.join(legacyGlobalDir, STANDING_FILE) : undefined)
    : null;

  const initialization = createMemoryInitializer(async (ctx) => {
    const timingPrefix = lazy ? "memory-init" : "session-start";
    if (lazy) migrateLegacyProjectMemoryDirs(agentRoot, config.projectsMemoryDir);
    if (!persistenceInitialized) {
      try {
        await measureLifecycle(`${timingPrefix}.persistence-sync`, async () => {
          // Startup reconciles the global files plus the current project only:
          // a full sweep over every projects-memory folder serialized
          // concurrent startups on the shared mutation-lock database.
          // /memory-sync-markdown remains the repair path for other scopes.
          const startupProject = ctx?.cwd
            ? detectProject(config.projectsMemoryDir, ctx.cwd).name
            : null;
          await migrateThenSyncMarkdownMemories(
            dbManager,
            shouldMigrateExtensionRoot ? legacyGlobalDir : null,
            globalDir,
            config.projectsMemoryDir,
            agentRoot,
            {
              onlyProjects: startupProject ? [startupProject] : [],
              onMigrationSucceeded: () => {
                databaseMigrationPending = false;
              },
            },
          );
        });
        persistenceInitialized = true;
      } catch (error) {
        if (lazy) throw error;
        // Best-effort only: migration or SQLite backfill must not block startup.
      }
    }

    await measureLifecycle(`${timingPrefix}.load`, async () => {
      await store.loadFromDisk();
    });

    if (persistenceInitialized) {
      try {
        pruneEphemeralReviewSessions(dbManager);
      } catch (err) {
        notifyMaintenance(`Ephemeral session cleanup failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
      }
      // Prune sessions older than the configured retention window to bound the
      // size of the session index database (see #183). Runs before
      // scheduleSessionBackfill so pruned sessions are never re-indexed by a
      // backfill started in the same startup.
      if (config.sessionRetentionDays && config.sessionRetentionDays > 0) {
        try {
          const pruneResult = pruneOldSessions(dbManager, config.sessionRetentionDays);
          if (pruneResult.sessionsRemoved > 0) {
            notifyMaintenance(`Pruned ${pruneResult.sessionsRemoved} old session(s) (> ${config.sessionRetentionDays} days old)`, "info");
          }
        } catch (err) {
          notifyMaintenance(`Session pruning failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
        }
      }
      try {
        await runRecoveryMaintenance({ config, globalDir });
      } catch (err) {
        notifyMaintenance(`Snapshot retention sweep failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
      }
      // Overflow episodes recorded by earlier writes are acted on here, at the
      // session-start boundary, not on the write path (#284). Fire-and-forget:
      // the consolidation is an LLM turn, and blocking startup on it would just
      // move the 180s wait from the tool call to the first prompt.
      scheduleSweep(store);
      scheduleHistory();
    }
  }, ctx => bindProjectFromCwd(ctx.cwd));

  const ensureMemoryReady: EnsureMemoryReady = (ctx, signal) => initialization.ensure(ctx, signal);
  const memoryPi = withMemoryInitialization(pi, initialization);

  // Skills and pinned instructions must be available even without a lookup.
  let releaseLocks: (() => void) | undefined;
  pi.on("session_start", async (_event, ctx) => {
    releaseLocks ??= AtomicLockCoordinator.registerSession();
    sessionContext = ctx;
    maintenance.bind(ctx);
    // Pinned directives must not depend on migration/SQLite being healthy.
    if (standingStore) await standingStore.load();
    if (!lazy) await ensureMemoryReady(ctx);
    refreshSkillProjectContext(ctx.cwd, isProjectTrusted(ctx));
    if (config.skillsEnabled) {
      await skillStore.migrateLegacySkills();
      await skillStore.ensureDiscoveredRoots();
    }
  });

  if (config.skillsEnabled) registerProjectSkillDiscoveryHandler(pi, skillStore, config.projectsMemoryDir, config.projectSkillsLocation);

  // ── 2. Inject memory policy by default; legacy mode keeps full frozen memory blocks ──
  pi.on("before_agent_start", async (event, _ctx) => {
    const promptContext = await buildPromptContext(config, store, projectStoreRef(), projectNameRef(), standingStore, isMemoryChildProcess());
    if (!promptContext) return;

    // pi 0.86+ hands handlers a normalized clone of these options and re-renders
    // the prompt from it, so appending through `appendSystemPrompt` keeps the
    // prompt a set of named sections; returning `systemPrompt` instead forces the
    // rendered text and flattens the sections for every later handler and for
    // section-aware providers (#251).
    //
    // Branch on that mechanism, not on the field: `systemPromptOptions` is on the
    // event at the 0.80.6 floor too, but 0.80.x-0.85.x pass the raw long-lived
    // base options and only apply a returned `systemPrompt`, so an append there
    // reaches no prompt and does not stay private either — it accumulates in the
    // object `ctx.getSystemPromptOptions()` hands to other extensions. Every
    // 0.86+ runner normalizes `sections` onto the clone it passes.
    const promptOptions = event.systemPromptOptions;
    if (promptOptions && "sections" in promptOptions) {
      promptOptions.appendSystemPrompt = [promptOptions.appendSystemPrompt, promptContext]
        .filter(Boolean)
        .join("\n\n");
      return;
    }

    return {
      systemPrompt: event.systemPrompt + "\n\n" + promptContext,
    };
  });

  // ── 3. Register action-specific memory write tools with SQLite sync ──
  configureMemoryToolProjectStore = registerMemoryTool(memoryPi, store, projectStoreRef, dbManager, projectNameRef, bindProjectFromCwd);

  // ── 4. Register the skill tool ──
  if (config.skillsEnabled) registerSkillTool(pi, skillStore);

  // ── 5. Setup background learning loop (with tool-call-aware nudge) ──
  setupBackgroundReview(pi, store, projectStoreRef, config, {
    dbManager,
    projectName: projectNameRef,
    ensureMemoryReady,
  });

  // ── 6. Setup session-end flush ──
  setupSessionFlush(pi, store, projectStoreRef, config, dbManager, projectNameRef, { ensureMemoryReady });

  // ── 7. Setup auto-consolidation (inject consolidator into stores) ──
  // Keep the failure in the tool result regardless; session-console logging is
  // separately configurable for users who already monitor tool results (#135).
  const runAutoConsolidation = async (
    target: "memory" | "user" | "failure",
    targetStore: MemoryStore,
    toolTarget: "memory" | "user" | "failure" | "project",
    signal?: AbortSignal,
  ) => {
    const result = await triggerConsolidation(
      pi,
      targetStore,
      target,
      signal,
      config.consolidationTimeoutMs,
      toolTarget,
      config,
      // A child is the normal route. Hosts that cannot start one consolidate in-process.
      canRunMemoryChild() ? null : sessionContext ?? null,
      dbManager,
      toolTarget === "project" ? projectNameRef() : null,
    );
    if (result.deferred) {
      notifyMaintenance(`Auto-consolidation for '${toolTarget}' deferred: ${result.error ?? "another session holds the consolidation lock"}`, "info");
    } else if (shouldWarnAutoConsolidationFailure(config.autoConsolidationWarnOnFailure, result.consolidated, result.partial === true)) {
      notifyMaintenance(`Auto-consolidation ${result.partial ? "partially " : ""}failed for '${toolTarget}': ${result.error ?? "no reason reported"}`, "warning");
    }
    return result;
  };

  store.setConsolidator((target, signal) => runAutoConsolidation(target, store, target, signal));
  configureProjectStore = (candidate) => {
    if (!candidate) return;
    candidate.setConsolidator((target, signal) =>
      runAutoConsolidation(target, candidate, target === "memory" ? "project" : target, signal),
    );
  };
  configureProjectStore(projectStore);
  registerConsolidateCommand(memoryPi, store, config.consolidationTimeoutMs, projectStoreRef, projectNameRef, config, dbManager);

  // ── 8. Setup correction detection ──
  setupCorrectionDetector(pi, store, projectStoreRef, config, dbManager, projectNameRef, { ensureMemoryReady });

  // ── 9. Register commands ──
  registerInsightsCommand(memoryPi, store, projectStoreRef, projectNameRef, dbManager);
  registerSkillsCommand(pi, skillStore);
  registerInterviewCommand(memoryPi, store);
  registerSwitchProjectCommand(pi, config);
  registerLearnMemoryCommand(pi);
  registerSyncMarkdownMemoriesCommand(memoryPi, dbManager, globalDir, config.projectsMemoryDir, agentRoot);
  registerReconcileMemoryCommand(memoryPi, config, globalDir);
  registerPreviewContextCommand(lazy ? pi : memoryPi, store, projectStoreRef, projectNameRef, config, standingStore);
  if (standingStore) registerStandingPinCommand(pi, standingStore);

  // ── 10. Live session indexing ──
  pi.on("message_end", async (_event, ctx) => {
    // Cold lazy sessions remain in Pi's JSONL files and are backfilled on use.
    if (lazy && !initialization.isReady()) return;
    scheduleLiveSessionIndex(dbManager, ctx.sessionManager, {
      state: liveIndexState,
      // A close is teardown noise, not a failure; real errors still warn.
      onError: (err) => reportLiveSessionIndexError(err, message => notifyMaintenance(message, "warning")),
    });
  });

  // ── 11. SQLite session search + extended memory ──
  registerSessionSearchTool(config.sessionSearch?.variant === "anchors" ? pi : memoryPi,
    dbManager, config.sessionSearch ?? { variant: "legacy" }, { isHistoryIncomplete: () => historyIncomplete });
  registerMemorySearchTool(memoryPi, dbManager, { usageTrackingEnabled: config.usageHitTrackingEnabled });
  const sameHistory = globalDir === defaultGlobalDir &&
    path.resolve(process.env.PI_CODING_AGENT_SESSION_DIR || sessionsDir) === path.resolve(sessionsDir);
  registerIndexSessionsCommand(memoryPi, config, {
    signal: manualImport.signal,
    dbManager: globalDir === defaultGlobalDir ? dbManager : undefined,
    onProgress(progress) {
      maintenance.report("manual", progress);
      if (sameHistory && progress.phase === "complete") {
        historyIncomplete = false;
        if (!backfillState.inProgress) maintenance.report("history", { phase: "idle", done: 0 });
      }
    },
  });

  // ── 12. Auto-index session on shutdown ──
  // Registered last, so this runs after the session-flush shutdown handler and
  // is the final DB activity. Close checkpoints the WAL unless a terminating
  // integrity worker could still hold a read lock.
  //
  // Ordering is safe: Pi's ExtensionRunner.emit() runs same-extension handlers
  // sequentially in registration order and awaits each one, so the flush above
  // fully completes before close() runs. WARNING: do not register another
  // DB-writing session_shutdown handler after this block — it would run after
  // close() and silently no-op.
  pi.on("session_shutdown", (_event, ctx) => shutdown(ctx).finally(() => releaseLocks?.()));

  async function shutdown(ctx: ExtensionContext) {
    // First, before anything is closed: no further live-index timer may be
    // queued for this session (#313).
    closeLiveSessionIndex(liveIndexState);
    manualImport.abort();
    automatic.abort();
    maintenance.close();
    closeSessionBackfill(backfillState);
    await initialization.close();
    // Cancelling a Promise-backed fiber alone would not wait for lease cleanup.
    await sweeps.drain(SESSION_BACKFILL_SHUTDOWN_TIMEOUT_MS);
    await sweeps.close();
    if (lazy && !initialization.isReady()) {
      databaseClosed = true;
      dbManager.close();
      return;
    }
    try {
      // Share the shutdown window. A blocked final read must not delay closing the database.
      const activeIndex = Effect.tryPromise({
        try: async (signal) => {
          const file = ctx.sessionManager.getSessionFile();
          if (file) await indexSessionFromFileAsync(dbManager, file, { signal });
        },
        catch: (error) => error,
      }).pipe(Effect.timeout(SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS));
      await measureLifecycle("shutdown.index-waits", () => Promise.allSettled([
        measureLifecycle("shutdown.active-index", () => runAbortable(activeIndex)),
        waitForSessionBackfill(SESSION_BACKFILL_SHUTDOWN_TIMEOUT_MS, backfillState),
        waitForLiveSessionIndex(SESSION_LIVE_INDEX_SHUTDOWN_TIMEOUT_MS, liveIndexState),
      ]));
    } finally {
      try {
        databaseClosed = true;
        measureLifecycleSync("shutdown.database-close", () => dbManager.close());
      } catch { /* best effort — never block shutdown */ }
    }
  }
}
