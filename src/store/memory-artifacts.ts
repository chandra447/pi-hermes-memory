/**
 * Shared memory-entry decoding and snapshot artifact names.
 *
 * Entry identity is decoded text plus optional project scope, so a snapshot and
 * the live file agree on what "the same entry" means. Retention and the
 * reconcile report both use these helpers; neither restores entries.
 */

import { createHmac } from "node:crypto";

export type MemoryArtifactKind = "recovery" | "retired" | "conflict";

export interface DecodedMemoryEntry {
  text: string;
  created: string;
  lastReferenced: string;
  project: string | null;
}

/** Decode an entry, falling back to today's date for legacy entries without metadata. */
export function decodeMemoryEntry(raw: string): DecodedMemoryEntry {
  const match = raw.match(
    /^(.*?)\s*<!--\s*created=([^,\r\n<>]+),\s*last=([^,\r\n<>]+)(?:,\s*project64=([A-Za-z0-9_-]+))?\s*-->\s*$/s,
  );
  if (match) {
    let project: string | null = null;
    if (match[4]) {
      try {
        project = Buffer.from(match[4], "base64url").toString("utf-8").trim() || null;
      } catch {
        project = null;
      }
    }
    return { text: match[1].trim(), created: match[2].trim(), lastReferenced: match[3].trim(), project };
  }
  const today = new Date().toISOString().split("T")[0];
  return { text: raw.trim(), created: today, lastReferenced: today, project: null };
}

export function memoryEntryIdentity(raw: string): string {
  const decoded = decodeMemoryEntry(raw);
  return JSON.stringify([decoded.text, decoded.project ?? null]);
}

/**
 * Ledger id: HMAC of one entry in one target file, independent of metadata
 * dates. The per-directory key keeps a short entry from being recovered out of
 * the ledger with a word list.
 */
export function memoryEntryId(key: Uint8Array, target: string, raw: string): string {
  return createHmac("sha256", key)
    .update(JSON.stringify([target, memoryEntryIdentity(raw)]))
    .digest("hex");
}

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

function escapedFileName(fileName: string): string {
  return fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function recoveryArtifactPattern(fileName: string): RegExp {
  return new RegExp(`^\\.${escapedFileName(fileName)}\\.recovery-\\d+-${UUID_PATTERN}$`, "i");
}

export function retiredArtifactPattern(fileName: string): RegExp {
  return new RegExp(`^\\.${escapedFileName(fileName)}\\.retired-\\d+-${UUID_PATTERN}$`, "i");
}

export function conflictArtifactPattern(fileName: string): RegExp {
  return new RegExp(`^\\.${escapedFileName(fileName)}\\.conflict-local-\\d+-${UUID_PATTERN}$`, "i");
}

/** Classify a file name as a snapshot artifact of `fileName`, or null. */
export function memoryArtifactKind(fileName: string, artifactName: string): MemoryArtifactKind | null {
  if (recoveryArtifactPattern(fileName).test(artifactName)) return "recovery";
  if (retiredArtifactPattern(fileName).test(artifactName)) return "retired";
  if (conflictArtifactPattern(fileName).test(artifactName)) return "conflict";
  return null;
}

/** Split file content into trimmed entries, ignoring a trailing separator. */
export function decodeArtifactEntries(content: string, delimiter = "\n§\n"): string[] {
  return content.trim()
    ? content.split(delimiter).map((entry) => entry.trim()).filter(Boolean)
    : [];
}
