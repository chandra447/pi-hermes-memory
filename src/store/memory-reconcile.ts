/**
 * Read-only reconciliation of snapshot artifacts against live memory stores
 * (#294). Every entry that exists only in a `.recovery-*`, `.retired-*` or
 * `.conflict-*` snapshot is classified with the entry ledger:
 *
 * - removed: the tool recorded a deliberate removal of that entry
 * - evicted: the tool dropped it on its own (capacity, consolidation), so the copy
 *   was kept and the drop is recorded rather than assumed
 * - unaccounted: the tool acknowledged the entry and never removed it
 * - unknown: no ledger record, so provenance is genuinely unknown
 *
 * Nothing is re-imported. Optional archive paths are searched for a copy so a
 * report can say whether an entry is still recoverable elsewhere.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { MemoryConfig } from "../types.ts";
import {
  ENTRY_DELIMITER,
  FAILURE_FILE,
  MEMORY_FILE,
  USER_FILE,
} from "../constants.ts";
import {
  decodeArtifactEntries,
  decodeMemoryEntry,
  memoryArtifactKind,
  memoryEntryId,
  memoryEntryIdentity,
} from "./memory-artifacts.ts";
import { MEMORY_LEDGER_KEY_FILE, readMemoryLedger, type MemoryLedgerKeyStatus } from "./entry-ledger.ts";
import { listMemoryStoreDirs } from "./recovery-maintenance.ts";

const ARTIFACT_READ_MAX_BYTES = 8 * 1024 * 1024;
const PREVIEW_LENGTH = 80;

type MemoryTarget = "memory" | "user" | "failure";

const TARGET_FILES: Record<MemoryTarget, string> = {
  memory: MEMORY_FILE,
  user: USER_FILE,
  failure: FAILURE_FILE,
};

export type ReconcileClassification = "removed" | "evicted" | "unaccounted" | "unknown";

export interface ReconcileFailure {
  path: string;
  message: string;
}

export interface ReconcileFinding {
  target: MemoryTarget;
  preview: string;
  classification: ReconcileClassification;
  artifacts: string[];
  archives: string[];
}

export interface ReconcileStoreReport {
  dir: string;
  label: string;
  liveEntries: number;
  findings: ReconcileFinding[];
  failures: ReconcileFailure[];
  /** State of the store's ledger, so a disabled or lagging feature is visible here. */
  ledgerKey: { status: MemoryLedgerKeyStatus; path: string; stale: { global: boolean; ids: number } };
}

export interface ReconcileTotals {
  stores: number;
  snapshotOnly: number;
  removed: number;
  evicted: number;
  unaccounted: number;
  unknown: number;
  archived: number;
}

export interface ReconcileReport {
  stores: ReconcileStoreReport[];
  archivePaths: string[];
  archiveFailures: ReconcileFailure[];
  totals: ReconcileTotals;
}

export interface ReconcileOptions {
  config: MemoryConfig;
  globalDir: string;
  archivePaths?: string[];
}

function preview(raw: string): string {
  const text = decodeMemoryEntry(raw).text.replace(/\s+/g, " ").trim();
  return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH)}...` : text;
}

async function readEntriesIfPresent(filePath: string, failures: ReconcileFailure[]): Promise<string[]> {
  try {
    return decodeArtifactEntries(await fs.readFile(filePath, "utf-8"), ENTRY_DELIMITER);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    failures.push({ path: filePath, message: error instanceof Error ? error.message : String(error) });
    return [];
  }
}

function memoryEntryMatchKey(target: MemoryTarget, raw: string): string {
  return JSON.stringify([target, memoryEntryIdentity(raw)]);
}

async function collectArchiveIdentities(
  archivePaths: string[],
  failures: ReconcileFailure[],
): Promise<Set<string>> {
  const identities = new Set<string>();
  const addEntries = (entries: string[]): void => {
    for (const entry of entries) {
      for (const target of Object.keys(TARGET_FILES) as MemoryTarget[]) {
        identities.add(memoryEntryMatchKey(target, entry));
      }
    }
  };
  const addFile = async (filePath: string): Promise<void> => {
    try {
      const state = await fs.lstat(filePath);
      if (!state.isFile() || state.size > ARTIFACT_READ_MAX_BYTES) return;
      addEntries(decodeArtifactEntries(await fs.readFile(filePath, "utf-8"), ENTRY_DELIMITER));
    } catch (error) {
      failures.push({ path: filePath, message: error instanceof Error ? error.message : String(error) });
    }
  };
  for (const archivePath of archivePaths) {
    try {
      const state = await fs.lstat(archivePath);
      if (!state.isDirectory()) {
        await addFile(archivePath);
        continue;
      }
      // Include dotfiles: a copied memory directory keeps its snapshots as hidden siblings.
      for (const name of await fs.readdir(archivePath)) {
        await addFile(path.join(archivePath, name));
      }
    } catch (error) {
      failures.push({ path: archivePath, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return identities;
}

async function reconcileStore(
  dir: string,
  label: string,
  archiveIdentities: Set<string>,
): Promise<ReconcileStoreReport> {
  const ledger = await readMemoryLedger(dir);
  const report: ReconcileStoreReport = {
    dir,
    label,
    liveEntries: 0,
    findings: [],
    failures: [],
    ledgerKey: {
      status: ledger.keyStatus,
      path: path.join(dir, MEMORY_LEDGER_KEY_FILE),
      stale: { global: ledger.staleGlobal, ids: ledger.staleIds.size },
    },
  };
  let names: string[] = [];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      report.failures.push({ path: dir, message: error instanceof Error ? error.message : String(error) });
    }
  }

  for (const target of Object.keys(TARGET_FILES) as MemoryTarget[]) {
    const fileName = TARGET_FILES[target];
    const live = await readEntriesIfPresent(path.join(dir, fileName), report.failures);
    report.liveEntries += live.length;
    const liveIdentities = new Set(live.map((entry) => memoryEntryMatchKey(target, entry)));
    const findings = new Map<string, ReconcileFinding>();

    for (const name of names) {
      if (memoryArtifactKind(fileName, name) === null) continue;
      const artifactPath = path.join(dir, name);
      let state;
      try {
        state = await fs.lstat(artifactPath);
      } catch {
        continue;
      }
      if (!state.isFile() || state.size > ARTIFACT_READ_MAX_BYTES) continue;
      let entries: string[];
      try {
        entries = decodeArtifactEntries(await fs.readFile(artifactPath, "utf-8"), ENTRY_DELIMITER);
      } catch (error) {
        report.failures.push({ path: artifactPath, message: error instanceof Error ? error.message : String(error) });
        continue;
      }
      for (const entry of entries) {
        const identity = memoryEntryMatchKey(target, entry);
        if (liveIdentities.has(identity)) continue;
        const existing = findings.get(identity);
        if (existing) {
          if (!existing.artifacts.includes(name)) existing.artifacts.push(name);
          continue;
        }
        const id = ledger.key ? memoryEntryId(ledger.key, target, entry) : null;
        findings.set(identity, {
          target,
          preview: preview(entry),
          classification: id !== null && ledger.removed.has(id)
            ? "removed"
            : id !== null && ledger.evicted.has(id)
              ? "evicted"
              : id !== null && ledger.acknowledged.has(id)
                ? "unaccounted"
                : "unknown",
          artifacts: [name],
          archives: archiveIdentities.has(identity) ? ["archive"] : [],
        });
      }
    }

    report.findings.push(...findings.values());
  }
  return report;
}

export async function reconcileMemoryArtifacts(options: ReconcileOptions): Promise<ReconcileReport> {
  const archivePaths = [...new Set(options.archivePaths ?? [])];
  const archiveFailures: ReconcileFailure[] = [];
  const archiveIdentities = await collectArchiveIdentities(archivePaths, archiveFailures);
  const stores: ReconcileStoreReport[] = [];
  for (const dir of await listMemoryStoreDirs(options)) {
    const label = path.resolve(dir) === path.resolve(options.globalDir) ? "global" : path.basename(dir);
    stores.push(await reconcileStore(dir, label, archiveIdentities));
  }

  const totals: ReconcileTotals = {
    stores: stores.length,
    snapshotOnly: 0,
    removed: 0,
    evicted: 0,
    unaccounted: 0,
    unknown: 0,
    archived: 0,
  };
  for (const store of stores) {
    for (const finding of store.findings) {
      totals.snapshotOnly++;
      totals[finding.classification]++;
      if (finding.archives.length > 0) totals.archived++;
    }
  }
  return { stores, archivePaths, archiveFailures, totals };
}
