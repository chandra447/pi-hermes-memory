/**
 * Append-only record of what the memory tool acknowledged and deliberately
 * removed, one line per entry identity (#294).
 *
 * Without it, an entry present in a snapshot but absent from the live file is
 * indistinguishable from an entry the user deleted on purpose. Records hold a
 * hash of the entry identity and never the entry text.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { memoryEntryId } from "./memory-artifacts.ts";

export const MEMORY_LEDGER_FILE = ".memory-ledger.jsonl";
export const MEMORY_LEDGER_ROTATED_FILE = ".memory-ledger.1.jsonl";
export const MEMORY_LEDGER_MAX_BYTES = 2 * 1024 * 1024;

export type MemoryLedgerOp = "ack" | "remove";

export interface MemoryLedgerRecord {
  v: 1;
  at: number;
  op: MemoryLedgerOp;
  target: "memory" | "user" | "failure";
  id: string;
}

export interface MemoryLedgerState {
  acknowledged: Set<string>;
  removed: Set<string>;
}

export function memoryLedgerRecord(
  target: MemoryLedgerRecord["target"],
  op: MemoryLedgerOp,
  raw: string,
  at = Date.now(),
): MemoryLedgerRecord {
  return { v: 1, at, op, target, id: memoryEntryId(target, raw) };
}

function parseRecords(content: string, into: Map<string, MemoryLedgerOp>): void {
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as Partial<MemoryLedgerRecord>;
      if (record.v !== 1 || typeof record.id !== "string" || record.id.length === 0) continue;
      if (record.op !== "ack" && record.op !== "remove") continue;
      into.set(record.id, record.op);
    } catch {
      // A torn or hand-edited line is skipped; the remaining records stay valid.
    }
  }
}

/** Read the rotated generation first, so the current file wins for a repeated id. */
export async function readMemoryLedger(memoryDir: string): Promise<MemoryLedgerState> {
  const ops = new Map<string, MemoryLedgerOp>();
  for (const name of [MEMORY_LEDGER_ROTATED_FILE, MEMORY_LEDGER_FILE]) {
    try {
      parseRecords(await fs.readFile(path.join(memoryDir, name), "utf-8"), ops);
    } catch {
      // Missing or unreadable generations leave earlier records in force.
    }
  }
  const acknowledged = new Set<string>();
  const removed = new Set<string>();
  for (const [id, op] of ops) {
    if (op === "remove") removed.add(id);
    else acknowledged.add(id);
  }
  return { acknowledged, removed };
}

/**
 * Append records, rotating the previous generation when the file would exceed
 * its bound. Callers treat a failure as "no record": classification then falls
 * back to unknown, never to a false loss or a false removal.
 */
export async function appendMemoryLedger(memoryDir: string, records: MemoryLedgerRecord[]): Promise<void> {
  if (records.length === 0) return;
  const ledgerPath = path.join(memoryDir, MEMORY_LEDGER_FILE);
  const content = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  await fs.mkdir(memoryDir, { recursive: true });
  try {
    const state = await fs.stat(ledgerPath);
    if (state.size + Buffer.byteLength(content) > MEMORY_LEDGER_MAX_BYTES) {
      await fs.rename(ledgerPath, path.join(memoryDir, MEMORY_LEDGER_ROTATED_FILE)).catch(() => undefined);
    }
  } catch {
    // No current generation yet.
  }
  await fs.appendFile(ledgerPath, content, { mode: 0o600 });
}
