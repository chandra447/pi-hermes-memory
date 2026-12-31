/**
 * Index sessions command — /memory-index-sessions imports past sessions into SQLite.
 */

import path from 'node:path';
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DatabaseManager } from '../store/db.ts';
import { getSessionStats, retentionCutoffMs } from '../store/session-indexer.ts';
import { runSessionHistory } from '../store/session-history-owner.ts';
import type { ReportProgress } from '../maintenance.ts';
import type { MemoryConfig } from '../types.ts';
import { AGENT_ROOT } from '../paths.ts';

const SESSIONS_DIR = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(AGENT_ROOT, 'sessions');

export interface IndexSessionsCommandOptions {
  /** Borrow the extension's database handle; the caller retains ownership. */
  dbManager?: DatabaseManager;
  sessionsDir?: string;
  onProgress?: ReportProgress;
  signal?: AbortSignal;
  leaseStaleMs?: number;
  leaseHeartbeatMs?: number;
  pollIntervalMs?: number;
  progressIntervalMs?: number;
  now?: () => number;
  batchYield?: () => Promise<void>;
}

export function registerIndexSessionsCommand(
  pi: ExtensionAPI,
  config: MemoryConfig,
  options: IndexSessionsCommandOptions = {},
): void {
  const sessionsDir = options.sessionsDir ?? SESSIONS_DIR;

  pi.registerCommand("memory-index-sessions", {
    description: "Import past Pi sessions into the search database",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      ctx.ui.notify('🔍 Scanning session directories...', 'info');

      const ownsManager = !options.dbManager;
      const dbManager = options.dbManager ?? new DatabaseManager(path.join(AGENT_ROOT, 'pi-hermes-memory'), {
        userMessageCustomTypes: config.userMessageCustomTypes,
      });
      const clearProgress = (): void => {
        try { options.onProgress?.({ phase: 'idle', done: 0 }); } catch { /* UI must not affect import */ }
      };

      try {
        const outcome = await runSessionHistory(dbManager, {
          sessionsDir,
          mode: 'manual',
          retentionCutoffMs: retentionCutoffMs(config.sessionRetentionDays),
          retentionDays: config.sessionRetentionDays,
          excludeDirs: config.sessionIndexExclude,
          signal: options.signal,
          onProgress: options.onProgress,
          onDiscovery: (summary) => {
            ctx.ui.notify(
              `📁 Found ${summary.sessionFiles} session files across ${summary.projectCount} projects${summary.nonSessionFiles > 0 ? ` (${summary.nonSessionFiles} non-session files will be skipped)` : ''}\n⏳ Indexing...`,
              'info',
            );
          },
          leaseStaleMs: options.leaseStaleMs,
          leaseHeartbeatMs: options.leaseHeartbeatMs,
          pollIntervalMs: options.pollIntervalMs,
          progressIntervalMs: options.progressIntervalMs,
          now: options.now,
          batchYield: options.batchYield,
        });
        if (outcome.status === 'failed' || outcome.status === 'partial-failed' && !outcome.result) {
          throw outcome.error ?? new Error('Session indexing failed');
        }
        if (outcome.status === 'closed' || outcome.status === 'paused') {
          clearProgress();
          return;
        }
        if (outcome.status === 'ownership-lost') {
          clearProgress();
          ctx.ui.notify('Session indexing stopped because another session took ownership.', 'warning');
          return;
        }
        if (outcome.status === 'partial-failed') clearProgress();

        const result = outcome.result ?? {
          sessionsProcessed: 0,
          sessionsIndexed: 0,
          sessionsSkipped: 0,
          messagesIndexed: 0,
          errors: [],
        };
        const stats = getSessionStats(dbManager);

        let output = `\n✅ Session indexing complete!\n\n`;
        output += `📊 Results:\n`;
        output += `├─ Sessions processed: ${result.sessionsProcessed}\n`;
        output += `├─ Sessions indexed: ${result.sessionsIndexed}\n`;
        output += `├─ Sessions skipped (already indexed): ${result.sessionsSkipped}\n`;
        if (result.nonSessionSkipped) {
          output += `├─ Non-session files skipped: ${result.nonSessionSkipped}\n`;
        }
        if (result.expiredSkipped) {
          output += `├─ Sessions skipped (outside retention): ${result.expiredSkipped}\n`;
        }
        output += `└─ Messages indexed: ${result.messagesIndexed}\n`;

        if (stats.projects.length > 0) {
          output += `\n📁 Projects indexed:\n`;
          for (const p of stats.projects) {
            output += `├─ ${p.project}: ${p.sessions} sessions, ${p.messages} messages\n`;
          }
        }

        output += `\n📈 Database totals:\n`;
        output += `├─ ${stats.totalSessions} sessions\n`;
        output += `├─ ${stats.totalMessages} messages\n`;
        output += `└─ ${stats.projects.length} projects\n`;

        if (result.errors.length > 0) {
          output += `\n⚠️ Errors (${result.errors.length}):\n`;
          for (const err of result.errors.slice(0, 3)) {
            output += `├─ ${err}\n`;
          }
          if (result.errors.length > 3) {
            output += `└─ ... and ${result.errors.length - 3} more\n`;
          }
        }

        output += `\n💡 Use the session_search tool to search across indexed sessions.`;

        ctx.ui.notify(output, 'info');
      } catch (err) {
        clearProgress();
        ctx.ui.notify(`❌ Session indexing failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        if (ownsManager) dbManager.close();
      }
    },
  });
}
