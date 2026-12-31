/**
 * Append-only record of what the memory tool acknowledged and deliberately
 * removed, one line per entry identity (#294).
 *
 * Without it, an entry present in a snapshot but absent from the live file is
 * indistinguishable from an entry the user deleted on purpose. Records hold an
 * HMAC of the entry identity under a random per-directory key and never the
 * entry text.
 */

import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { memoryEntryId } from "./memory-artifacts.ts";

export const MEMORY_LEDGER_FILE = ".memory-ledger.jsonl";
export const MEMORY_LEDGER_ROTATED_FILE = ".memory-ledger.1.jsonl";
export const MEMORY_LEDGER_KEY_FILE = ".memory-ledger.key";
export const MEMORY_LEDGER_STALE_FILE = ".memory-ledger.stale";
export const MEMORY_LEDGER_MAX_BYTES = 2 * 1024 * 1024;
const STALE_ID_CAP = 256;

/** Ids whose newest record may never have landed, so a removal for them cannot be trusted. */
type StaleMarker = { at: number; ids: string[]; global: boolean };

export type MemoryLedgerOp = "ack" | "remove" | "evict";

export interface MemoryLedgerRecord {
  v: 1;
  at: number;
  op: MemoryLedgerOp;
  target: "memory" | "user" | "failure";
  id: string;
}

export type MemoryLedgerKeyStatus = "ok" | "missing" | "malformed" | "unreadable";

export interface MemoryLedgerState {
  acknowledged: Set<string>;
  /** Deliberate removals only: an identity here earns no absent-entry preference. */
  removed: Set<string>;
  /** Dropped by the tool on its own (capacity, consolidation), not by a decision. */
  evicted: Set<string>;
  /** Null when no record can be verified, which keeps every absent entry. */
  key: Buffer | null;
  keyStatus: MemoryLedgerKeyStatus;
  /** Highest record time that survived this read, used to keep new records ordered. */
  maxAt: number;
  /** Identities whose removal is untrusted because an append for them may have been skipped. */
  staleIds: Set<string>;
  /** Every removal is untrusted: the marker overflowed or could not be read. */
  staleGlobal: boolean;
}

/** Any append that did not land, so the caller can warn instead of staying silent. */
export class MemoryLedgerAppendError extends Error {
  constructor(readonly cause: unknown) {
    super("Entry ledger append failed; this write was not recorded.");
    this.name = "MemoryLedgerAppendError";
  }
}

/** A key file that exists but cannot be used, so writing records would be guesswork. */
export class MemoryLedgerKeyError extends Error {
  constructor(readonly status: MemoryLedgerKeyStatus, readonly keyPath: string) {
    super(status === "malformed"
      ? `Memory ledger key ${keyPath} is not 64 hex characters; replace it to resume recording.`
      : `Memory ledger key ${keyPath} cannot be read; fix its permissions to resume recording.`);
    this.name = "MemoryLedgerKeyError";
  }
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
  if (existing.key) return existing.key;
  // An absent key is the normal first write. One that exists but cannot be used
  // is a store defect, and guessing past it would disable classification quietly.
  if (existing.status !== "missing") throw new MemoryLedgerKeyError(existing.status, keyPath);
  await fs.mkdir(memoryDir, { recursive: true });
  try {
    await fs.writeFile(keyPath, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const created = await readKey(keyPath);
  if (!created.key) throw new MemoryLedgerKeyError(created.status, keyPath);
  return created.key;
}

async function readKey(keyPath: string): Promise<{ key: Buffer | null; status: MemoryLedgerKeyStatus }> {
  let text: string;
  try {
    text = (await fs.readFile(keyPath, "utf-8")).trim();
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { key: null, status: missing ? "missing" : "unreadable" };
  }
  if (!/^[0-9a-f]{64}$/i.test(text)) return { key: null, status: "malformed" };
  return { key: Buffer.from(text, "hex"), status: "ok" };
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
      // `evict` is an addition, not a version bump: a reader that predates it
      // skips one line and keeps the absent-entry preference, where a v2 would
      // make every reader skip every record.
      if (record.op !== "ack" && record.op !== "remove" && record.op !== "evict") continue;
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

/** Identity of both ledger generations, so a read that straddles a rotation is redone. */
async function generationStamp(memoryDir: string): Promise<string> {
  const parts: string[] = [];
  for (const name of [MEMORY_LEDGER_ROTATED_FILE, MEMORY_LEDGER_FILE]) {
    try {
      const state = await fs.stat(path.join(memoryDir, name));
      parts.push(`${state.ino}:${state.size}:${state.mtimeMs}`);
    } catch {
      parts.push("missing");
    }
  }
  return parts.join("|");
}

/**
 * Read the rotated generation first, so the current file wins for a repeated id.
 * A rotation between the two reads would skip a whole generation and leave an
 * older removal standing over a newer acknowledgement, so the read is stamped.
 */
export async function readMemoryLedger(memoryDir: string): Promise<MemoryLedgerState> {
  const { key, status } = await readKey(path.join(memoryDir, MEMORY_LEDGER_KEY_FILE));
  const marker = await readStaleMarker(memoryDir);
  const empty = (): MemoryLedgerState => ({
    acknowledged: new Set(),
    removed: new Set(),
    evicted: new Set(),
    key,
    keyStatus: status,
    maxAt: 0,
    staleIds: new Set(marker.ids),
    staleGlobal: marker.global,
  });
  if (!key) return empty();
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await generationStamp(memoryDir);
    const resolved = new Map<string, ResolvedRecord>();
    let seq = 0;
    for (const name of [MEMORY_LEDGER_ROTATED_FILE, MEMORY_LEDGER_FILE]) {
      try {
        seq = parseRecords(await fs.readFile(path.join(memoryDir, name), "utf-8"), resolved, seq);
      } catch {
        // Missing or unreadable generations leave earlier records in force.
      }
    }
    if ((await generationStamp(memoryDir)) !== before) continue;
    const acknowledged = new Set<string>();
    const removed = new Set<string>();
    const evicted = new Set<string>();
    let maxAt = 0;
    for (const [id, record] of resolved) {
      maxAt = Math.max(maxAt, record.at);
      if (record.op === "remove") removed.add(id);
      else if (record.op === "evict") evicted.add(id);
      else acknowledged.add(id);
    }
    // A marker means some record never landed: a removal it names may have been
    // revoked by the append that failed, so that removal stops counting.
    if (marker.global) removed.clear();
    else for (const id of marker.ids) removed.delete(id);
    return {
      acknowledged,
      removed,
      evicted,
      key,
      keyStatus: status,
      maxAt,
      staleIds: new Set(marker.ids),
      staleGlobal: marker.global,
    };
  }
  // Still moving after one retry: keep nothing from a torn read, so every
  // classification degrades to unknown instead of trusting a stale removal.
  return empty();
}

async function readStaleMarker(memoryDir: string): Promise<StaleMarker> {
  const markerPath = path.join(memoryDir, MEMORY_LEDGER_STALE_FILE);
  let text: string;
  try {
    text = await fs.readFile(markerPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { at: 0, ids: [], global: false };
    // An unreadable marker is indistinguishable from a lost one.
    return { at: 0, ids: [], global: true };
  }
  try {
    const parsed = JSON.parse(text) as Partial<StaleMarker>;
    const ids = Array.isArray(parsed.ids) ? parsed.ids.filter((id): id is string => typeof id === "string") : [];
    return { at: typeof parsed.at === "number" ? parsed.at : 0, ids, global: parsed.global === true };
  } catch {
    return { at: 0, ids: [], global: true };
  }
}

/**
 * Record that an append was skipped or failed, naming the identities whose newest
 * record may never land — their removal must not be trusted until a later append
 * for the same identity succeeds.
 */
export async function markMemoryLedgerStale(memoryDir: string, ids: string[], at = Date.now()): Promise<void> {
  const markerPath = path.join(memoryDir, MEMORY_LEDGER_STALE_FILE);
  const previous = await readStaleMarker(memoryDir);
  const merged = new Set(previous.ids);
  for (const id of ids) merged.add(id);
  const capped = [...merged].slice(0, STALE_ID_CAP);
  const marker: StaleMarker = {
    at,
    ids: capped,
    // Naming a few ids cannot restore an unknown scope, so an existing global
    // flag survives every rewrite.
    global: previous.global || merged.size > STALE_ID_CAP,
  };
  try {
    const tempPath = `${markerPath}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(marker), { mode: 0o600 });
    await fs.rename(tempPath, markerPath);
  } catch {
    // The same directory just failed to accept an append, so nothing durable can
    // record the gap; the store stays best-effort, as design.md now states.
  }
}

/** Clear stale ids that a successful append has now re-recorded. */
async function clearStaleIds(memoryDir: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const markerPath = path.join(memoryDir, MEMORY_LEDGER_STALE_FILE);
  const marker = await readStaleMarker(memoryDir);
  // A global or unreadable marker means "unknown scope", not "nothing to keep":
  // clearing it here would silently re-trust every removal it was suppressing.
  if (marker.global) return;
  if (marker.ids.length === 0) return;
  const remaining = marker.ids.filter((id) => !ids.includes(id));
  try {
    if (remaining.length === 0) {
      await fs.unlink(markerPath);
    } else {
      const tempPath = `${markerPath}.${process.pid}.${randomUUID()}.tmp`;
      await fs.writeFile(tempPath, JSON.stringify({ ...marker, ids: remaining }), { mode: 0o600 });
      await fs.rename(tempPath, markerPath);
    }
  } catch {
    // A marker that will not clear keeps removals untrusted, which keeps copies.
  }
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
  const lines = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  const ids = records.map((record) => record.id);
  try {
    const bytes = Buffer.byteLength(lines);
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
    await fs.appendFile(ledgerPath, lines, { mode: 0o600 });
  } catch (error) {
    // The newest intent is the record that did not land, so a removal already on
    // disk would otherwise outlive a re-add. Name the identities before rethrowing.
    await markMemoryLedgerStale(memoryDir, ids);
    if (error instanceof MemoryLedgerRotationError) throw error;
    throw new MemoryLedgerAppendError(error);
  }
  await clearStaleIds(memoryDir, ids);
}
