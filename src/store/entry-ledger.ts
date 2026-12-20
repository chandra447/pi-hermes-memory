/**
 * Append-only record of what the memory tool acknowledged and deliberately
 * removed, one line per entry identity (#294).
 *
 * Without it, an entry present in a snapshot but absent from the live file is
 * indistinguishable from an entry the user deleted on purpose. Records hold an
 * HMAC of the entry identity under a random per-directory key and never the
 * entry text.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { memoryEntryId } from "./memory-artifacts.ts";

export const MEMORY_LEDGER_FILE = ".memory-ledger.jsonl";
export const MEMORY_LEDGER_ROTATED_FILE = ".memory-ledger.1.jsonl";
export const MEMORY_LEDGER_KEY_FILE = ".memory-ledger.key";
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
  /** Null when the directory has no key yet, so no record can be verified. */
  key: Buffer | null;
}

export class MemoryLedgerRotationError extends Error {
  constructor(cause?: unknown) {
    super("Memory ledger rotation failed; the record was not appended.");
    this.name = "MemoryLedgerRotationError";
    this.cause = cause;
  }
}

export function memoryLedgerRecord(
  key: Uint8Array,
  target: MemoryLedgerRecord["target"],
  op: MemoryLedgerOp,
  raw: string,
  at = Date.now(),
): MemoryLedgerRecord {
  return { v: 1, at, op, target, id: memoryEntryId(key, target, raw) };
}

/** Create the per-directory key on first use; concurrent creators settle on the winner. */
export async function ensureMemoryLedgerKey(memoryDir: string): Promise<Buffer> {
  const keyPath = path.join(memoryDir, MEMORY_LEDGER_KEY_FILE);
  const existing = await readKey(keyPath);
  if (existing) return existing;
  await fs.mkdir(memoryDir, { recursive: true });
  try {
    await fs.writeFile(keyPath, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const created = await readKey(keyPath);
  if (!created) throw new Error("Memory ledger key could not be created.");
  return created;
}

async function readKey(keyPath: string): Promise<Buffer | null> {
  try {
    const text = (await fs.readFile(keyPath, "utf-8")).trim();
    return /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : null;
  } catch {
    return null;
  }
}

type ResolvedRecord = { op: MemoryLedgerOp; at: number; seq: number };

function parseRecords(content: string, into: Map<string, ResolvedRecord>, startSeq: number): number {
  let seq = startSeq;
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    seq++;
    try {
      const record = JSON.parse(line) as Partial<MemoryLedgerRecord>;
      if (record.v !== 1 || typeof record.id !== "string" || record.id.length === 0) continue;
      if (record.op !== "ack" && record.op !== "remove") continue;
      // A flush can land after a newer mutation, so `at` decides and file order
      // only breaks ties. `at` is stamped while the mutation still held the lock.
      const at = typeof record.at === "number" ? record.at : 0;
      const current = into.get(record.id);
      if (current && (current.at > at || (current.at === at && current.seq > seq))) continue;
      into.set(record.id, { op: record.op, at, seq });
    } catch {
      // A torn or hand-edited line is skipped; the remaining records stay valid.
    }
  }
  return seq;
}

/** Read the rotated generation first, so the current file wins for a repeated id. */
export async function readMemoryLedger(memoryDir: string): Promise<MemoryLedgerState> {
  const key = await readKey(path.join(memoryDir, MEMORY_LEDGER_KEY_FILE));
  const acknowledged = new Set<string>();
  const removed = new Set<string>();
  if (!key) return { acknowledged, removed, key };
  const resolved = new Map<string, ResolvedRecord>();
  let seq = 0;
  for (const name of [MEMORY_LEDGER_ROTATED_FILE, MEMORY_LEDGER_FILE]) {
    try {
      seq = parseRecords(await fs.readFile(path.join(memoryDir, name), "utf-8"), resolved, seq);
    } catch {
      // Missing or unreadable generations leave earlier records in force.
    }
  }
  for (const [id, record] of resolved) {
    if (record.op === "remove") removed.add(id);
    else acknowledged.add(id);
  }
  return { acknowledged, removed, key };
}

async function rotate(memoryDir: string): Promise<void> {
  const ledgerPath = path.join(memoryDir, MEMORY_LEDGER_FILE);
  const rotatedPath = path.join(memoryDir, MEMORY_LEDGER_ROTATED_FILE);
  try {
    await fs.rename(ledgerPath, rotatedPath);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
  }
  // A held-open handle (common on Windows) fails the first rename; one retry
  // keeps the bound instead of letting the file grow.
  await fs.rename(ledgerPath, rotatedPath);
}

/**
 * Append records, rotating the previous generation when the file would exceed
 * its bound. Callers treat a failed rotation as "no record" instead of writing
 * past the cap: classification then falls back to unknown, never to a false
 * loss or a false removal.
 */
export async function appendMemoryLedger(memoryDir: string, records: MemoryLedgerRecord[]): Promise<void> {
  if (records.length === 0) return;
  const ledgerPath = path.join(memoryDir, MEMORY_LEDGER_FILE);
  const bytes = Buffer.byteLength(records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  await fs.mkdir(memoryDir, { recursive: true });
  let size = 0;
  try {
    size = (await fs.stat(ledgerPath)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (size > 0 && size + bytes > MEMORY_LEDGER_MAX_BYTES) {
    try {
      await rotate(memoryDir);
    } catch (error) {
      throw new MemoryLedgerRotationError(error);
    }
  }
  await fs.appendFile(ledgerPath, records.map((record) => JSON.stringify(record)).join("\n") + "\n", { mode: 0o600 });
}
