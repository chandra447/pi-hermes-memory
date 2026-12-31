import { userMessageFromEntry } from "../user-message.ts";
import { readSessionRecords, type SearchEntry } from './session-stream.ts';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Parsed session data from a JSONL file.
 */
export interface ParsedSession {
  id: string;
  project: string;
  cwd: string;
  startedAt: string;
  endedAt: string | null;
  messages: ParsedMessage[];
}

/**
 * A single parsed message from a session.
 */
export interface ParsedMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: string;
  toolCalls?: string[];
  customType?: string;
}

/**
 * Raw JSONL entry types.
 */
interface JsonlEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  cwd?: string;
  message?: {
    role?: string;
    content?: unknown;
    timestamp?: number;
  };
  customType?: string;
  [key: string]: unknown;
}

/**
 * Extract text content from a message's content array.
 */
function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;

    switch (b.type) {
      case 'text':
        if (typeof b.text === 'string') parts.push(b.text);
        break;
      case 'thinking':
        // Skip thinking blocks — they're internal reasoning
        break;
      case 'tool_use':
        // Skip tool_use blocks — we track tool calls separately
        break;
      case 'tool_result':
        // Tool results commonly contain full file or command output. They are
        // ephemeral and can be very large; tool names are indexed separately.
        break;
    }
  }
  return parts.join('\n').trim();
}

/**
 * Extract tool call names from a message's content array.
 */
function extractToolCalls(content: unknown): string[] | undefined {
  if (!Array.isArray(content)) return undefined;

  const toolNames: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if ((b.type === 'tool_use' || b.type === 'toolCall') && typeof b.name === 'string') {
      toolNames.push(b.name);
    }
  }
  return toolNames.length > 0 ? toolNames : undefined;
}

/** Index the same native entry identically from JSONL and from a live session snapshot. */
export function parseMessageEntry(value: unknown, types?: readonly string[]): ParsedMessage | null {
  const entry = value as Partial<JsonlEntry> | null;
  if (!entry || typeof entry.id !== 'string' || typeof entry.timestamp !== 'string') return null;
  const message = entry.type === 'message' ? entry.message : userMessageFromEntry(entry, types);
  const role = message?.role;
  if (!message || (role !== 'user' && role !== 'assistant' && role !== 'system')) return null;
  const content = extractTextContent(message.content);
  if (!content) return null;
  return {
    id: entry.id, role, content, timestamp: entry.timestamp,
    toolCalls: role === 'assistant' ? extractToolCalls(message.content) : undefined,
    ...(entry.type === 'custom_message' ? { customType: entry.customType } : {}),
  };
}

/** Convert a streamed record with the same semantics as {@link parseMessageEntry}. */
export function messageFromSearchEntry(entry: SearchEntry, types?: readonly string[]): ParsedMessage | null {
  if (entry.type === 'message') {
    if (!entry.id || !entry.timestamp) return null;
    const role = entry.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'system') return null;
    if (!entry.content) return null;
    return {
      id: entry.id,
      role,
      content: entry.content,
      timestamp: entry.timestamp,
      toolCalls: role === 'assistant' ? entry.toolCalls : undefined,
    };
  }
  if (entry.type === 'custom_message') {
    if (!entry.id || !entry.timestamp || !entry.customType) return null;
    const projected = userMessageFromEntry({
      type: 'custom_message',
      id: entry.id,
      timestamp: entry.timestamp,
      customType: entry.customType,
      content: entry.content,
      display: false,
    }, types);
    if (!projected || projected.role !== 'user') return null;
    const content = extractTextContent(projected.content);
    if (!content) return null;
    return {
      id: entry.id,
      role: 'user',
      content,
      timestamp: entry.timestamp,
      toolCalls: undefined,
      customType: entry.customType,
    };
  }
  return null;
}

/**
 * Parse a Pi session JSONL file.
 *
 * @param filePath — Path to the .jsonl file
 * @returns Parsed session data, or null if the file is invalid
 */
export function parseSessionFile(filePath: string, types?: readonly string[]): ParsedSession | null {
  let sessionId: string | null = null;
  let sessionCwd: string | null = null;
  let sessionTimestamp: string | null = null;
  const messages: ParsedMessage[] = [];

  for (const record of readSessionRecords(filePath, 0, undefined, undefined, types)) {
    const entry = record?.entry;
    if (!entry) continue;
    if (entry.type === 'session') {
      sessionId = entry.id || null;
      sessionCwd = entry.cwd || null;
      sessionTimestamp = entry.timestamp || null;
      continue;
    }
    const message = messageFromSearchEntry(entry, types);
    if (message) messages.push(message);
  }

  if (!sessionId || !sessionCwd || !sessionTimestamp) return null;

  // The directory is named like "--Users-name-Documents-project--"; the last
  // segment is the human project name.
  const project = sessionCwd.split('/').pop() ?? sessionCwd;

  return {
    id: sessionId,
    project,
    cwd: sessionCwd,
    startedAt: sessionTimestamp,
    endedAt: null, // We don't know when it ended from the JSONL
    messages,
  };
}

/**
 * Get all session JSONL files for a project (or all projects).
 *
 * @param sessionsDir — Path to ~/.pi/agent/sessions/
 * @param projectDir — Optional: specific project directory name (e.g., "--Users-...--")
 * @returns Array of file paths
 */
export function isSessionFile(filePath: string): boolean {
  const SNIFF_BYTES = 4096;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(SNIFF_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, SNIFF_BYTES, 0);
    if (bytesRead === 0) return false;
    const text = buf.subarray(0, bytesRead).toString('utf-8').replace(/^\uFEFF/, '');
    const newline = text.indexOf('\n');
    const firstLine = (newline === -1 ? text : text.slice(0, newline)).trim();
    if (!firstLine) return false;
    try {
      const entry: unknown = JSON.parse(firstLine);
      if (entry === null || typeof entry !== 'object') return false;
      return 'type' in entry && entry.type === 'session';
    } catch {
      // Unparseable first line. If no newline was observed the line may simply
      // run past the sniff window (a truncated fragment) — fail open and let
      // the full parser decide, so a real session with a big header is never
      // silently dropped. A complete line that fails to parse is foreign.
      return newline === -1;
    }
  } catch {
    return true;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export type SessionFileClassification = 'session' | 'non-session' | 'damaged';

/**
 * Three-way file classification for indexing.
 *
 * `isSessionFile` remains the strict recognition predicate for compatibility.
 * Indexing uses this classifier so a damaged first line can still reach the
 * parser, while blank and non-session-first-line files stay artifacts.
 */
export function classifySessionFile(filePath: string): SessionFileClassification {
  const SNIFF_BYTES = 4096;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(SNIFF_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, SNIFF_BYTES, 0);
    if (bytesRead === 0) return 'non-session';
    const text = buf.subarray(0, bytesRead).toString('utf-8').replace(/^\uFEFF/, '');
    const newline = text.indexOf('\n');
    const firstLine = (newline === -1 ? text : text.slice(0, newline)).trim();
    if (!firstLine) return 'non-session';
    let parsed: unknown;
    try {
      parsed = JSON.parse(firstLine);
    } catch {
      // Damaged complete line or a header longer than the sniff window: let
      // the parser decide and recover a session header later in the file.
      return 'damaged';
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'non-session';
    const entry = parsed as { type?: unknown; id?: unknown; cwd?: unknown; timestamp?: unknown };
    if (entry.type !== 'session') return 'non-session';
    return entry.id && entry.cwd && entry.timestamp ? 'session' : 'damaged';
  } catch {
    // Unreadable files reach the parser's error path; they are not artifacts.
    return 'damaged';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Match a first-level directory name against exact names or `*` globs. */
export function matchesSessionExcludeDir(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    const normalized = pattern.trim();
    if (normalized.length === 0) return false;
    if (!normalized.includes('*')) return normalized === name;
    const escaped = normalized.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp(`^${escaped}$`).test(name);
  });
}

export function getSessionFiles(
  sessionsDir: string,
  projectDir?: string,
  excludeDirs: string[] = [],
  sessionOnly = false,
): string[] {
  const collect = (dir: string, recursive: boolean): string[] => {
    if (!fs.existsSync(dir)) return [];
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir)) {
      const entryPath = path.join(dir, entry);
      const stat = fs.statSync(entryPath);
      if (stat.isDirectory()) {
        if (recursive && matchesSessionExcludeDir(entry, excludeDirs)) {
          // User-configured exclusion (sessionIndexExclude): skip the whole dir.
          continue;
        }
        if (recursive) {
          // Scan .jsonl files inside project subdirectories
          for (const f of fs.readdirSync(entryPath)) {
            if (f.endsWith('.jsonl')) {
              out.push(path.join(entryPath, f));
            }
          }
        }
      } else if (stat.isFile() && entry.endsWith('.jsonl')) {
        out.push(entryPath);
      }
    }
    return out;
  };
  const files = projectDir
    ? collect(path.join(sessionsDir, projectDir), false)
    : collect(sessionsDir, true);
  return sessionOnly ? files.filter(isSessionFile) : files;
}

/**
 * Decode a project directory name to a human-readable project name.
 * "--Users-chandrateja-Documents-pi-hermes-memory--" → "pi-hermes-memory"
 */
export function decodeProjectDir(dirName: string): string {
  // Remove leading/trailing dashes
  const cleaned = dirName.replace(/^-+|-+$/g, '');
  // Split by dash and take the last segment (project name)
  const segments = cleaned.split('-');
  return segments[segments.length - 1] ?? cleaned;
}
