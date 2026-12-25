/**
 * /memory-reconcile — report entries that survive only in snapshot artifacts,
 * classified by the entry ledger. Read-only: nothing is re-imported, because a
 * snapshot cannot tell an intentionally deleted entry from a lost one.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { MemoryConfig } from "../types.ts";
import { reconcileMemoryArtifacts, type ReconcileReport } from "../store/memory-reconcile.ts";

const MAX_LISTED_ENTRIES = 10;

export function formatReconcileReport(report: ReconcileReport): string {
  const { totals } = report;
  let output = "\n🧭 Memory Reconcile — snapshots vs live stores\n\n📊 Totals:\n";
  output += `├─ Stores scanned: ${totals.stores}\n`;
  output += `├─ Snapshot-only entries: ${totals.snapshotOnly}\n`;
  output += `├─ Removed deliberately (recorded): ${totals.removed}\n`;
  output += `├─ Evicted by the tool (recorded, copy kept): ${totals.evicted}\n`;
  output += `├─ Unaccounted (acknowledged, no recorded removal): ${totals.unaccounted}\n`;
  output += `├─ Unknown provenance: ${totals.unknown}\n`;
  output += `└─ Recoverable from an archive: ${totals.archived}\n`;

  const unaccounted = report.stores.flatMap((store) =>
    store.findings
      .filter((finding) => finding.classification === "unaccounted")
      .map((finding) => ({ store: store.label, finding })));
  if (unaccounted.length === 0) {
    output += "\n✅ No unaccounted entries: every snapshot-only entry was either removed deliberately or has no ledger record.\n";
  } else {
    output += `\n⚠️ Unaccounted entries (${unaccounted.length}) — a manual edit looks the same as a loss:\n`;
    for (const [index, item] of unaccounted.slice(0, MAX_LISTED_ENTRIES).entries()) {
      const archiveNote = item.finding.archives.length > 0 ? " (also in an archive)" : "";
      const connector = index === Math.min(unaccounted.length, MAX_LISTED_ENTRIES) - 1 ? "└─" : "├─";
      output += `${connector} [${item.store}/${item.finding.target}] ${item.finding.preview} — ${item.finding.artifacts[0]}${archiveNote}\n`;
    }
    if (unaccounted.length > MAX_LISTED_ENTRIES) {
      output += `└─ ... and ${unaccounted.length - MAX_LISTED_ENTRIES} more\n`;
    }
  }

  const staleStores = report.stores.filter((store) => store.ledgerKey.stale.global || store.ledgerKey.stale.ids > 0);
  if (staleStores.length > 0) {
    output += `\n⚠️ Entry ledger is behind in ${staleStores.length} store(s): a record did not land, so the removals it names are not trusted.\n`;
    for (const store of staleStores) {
      const scope = store.ledgerKey.stale.global
        ? "every removal"
        : `${store.ledgerKey.stale.ids} identities`;
      output += `└─ [${store.label}] ${scope} classified unknown until an append for those identities lands\n`;
    }
  }

  const brokenKeys = report.stores.filter((store) =>
    store.ledgerKey.status === "malformed" || store.ledgerKey.status === "unreadable");
  if (brokenKeys.length > 0) {
    output += `\n⚠️ Entry ledger disabled in ${brokenKeys.length} store(s), so every classification above is unknown:\n`;
    for (const store of brokenKeys) {
      output += `└─ [${store.label}] ${store.ledgerKey.path} is ${store.ledgerKey.status === "malformed" ? "not 64 hex characters" : "unreadable"}\n`;
    }
  }

  const failures = [...report.stores.flatMap((store) => store.failures), ...report.archiveFailures];
  if (failures.length > 0) {
    output += `\n⚠️ Unreadable paths (${failures.length}):\n`;
    for (const [index, failure] of failures.slice(0, 5).entries()) {
      const connector = index === Math.min(failures.length, 5) - 1 ? "└─" : "├─";
      output += `${connector} ${failure.path}: ${failure.message}\n`;
    }
    if (failures.length > 5) output += `└─ ... and ${failures.length - 5} more\n`;
  }

  if (report.archivePaths.length > 0) {
    output += `\n📚 Archives searched: ${report.archivePaths.join(", ")}\n`;
  }
  output += "\n💡 Read-only report. Nothing was re-imported; restore an entry you know was lost with the memory tool.\n";
  return output;
}

export function registerReconcileMemoryCommand(
  pi: ExtensionAPI,
  config: MemoryConfig,
  globalDir: string,
): void {
  pi.registerCommand("memory-reconcile", {
    description: "Report entries that exist only in memory snapshots (read-only)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      // Trailing arguments are archive files or directories to search for a copy;
      // quotes keep a path with spaces together.
      const archivePaths = [...String(args ?? "").matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)]
        .map((match) => match[1] ?? match[2] ?? match[3])
        .filter(Boolean);
      try {
        const report = await reconcileMemoryArtifacts({ config, globalDir, archivePaths });
        const severity = report.totals.unaccounted > 0 ? "warning" : "info";
        ctx.ui.notify(formatReconcileReport(report), severity);
      } catch (error) {
        ctx.ui.notify(
          `❌ Memory reconcile failed: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });
}
