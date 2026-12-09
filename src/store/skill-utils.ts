import * as fs from "node:fs/promises";
import type { SkillDocument, SkillScope } from "../types.js";

export interface ParsedSkillFile {
  meta: Record<string, string>;
  body: string;
}

function parseScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through to raw trimmed
    }
  }
  return trimmed;
}

interface FrontmatterEntry {
  key: string;
  /** Index of the key line in the frontmatter's line array. */
  start: number;
  /** Index one past the last line of this entry (its block scalar included). */
  end: number;
  value: string;
}

const TOP_LEVEL_KEY = /^([A-Za-z0-9_.-]+)\s*:([\s\S]*)$/;
const BLOCK_SCALAR_HEADER = /^[|>][+-]?[0-9]?$/;

/**
 * Split a frontmatter block into top-level entries.
 *
 * An entry owns the lines of its value: a block scalar (`>` folded, `|`
 * literal, with optional chomping/indent indicators) continues over every
 * following indented or blank line, and nested mappings (`metadata:` with
 * indented `key: value` children) stay attached to their parent. Tracking the
 * span is what lets a rewrite replace one key without touching the rest.
 */
function parseFrontmatterEntries(lines: string[]): FrontmatterEntry[] {
  const entries: FrontmatterEntry[] = [];

  for (let i = 0; i < lines.length; i++) {
    const match = TOP_LEVEL_KEY.exec(lines[i]);
    if (!match) continue;

    const key = match[1].trim();
    const rawValue = match[2].trim();
    let end = i + 1;

    if (BLOCK_SCALAR_HEADER.test(rawValue)) {
      while (end < lines.length && (lines[end].trim() === "" || /^\s/.test(lines[end]))) end++;
      entries.push({ key, start: i, end, value: readBlockScalar(lines.slice(i + 1, end), rawValue) });
      i = end - 1;
      continue;
    }

    if (rawValue === "") {
      // Nested mapping: keep indented children with the parent.
      while (end < lines.length && (lines[end].trim() === "" || /^\s/.test(lines[end]))) end++;
    }

    entries.push({ key, start: i, end, value: parseScalar(rawValue) });
    i = end - 1;
  }

  return entries;
}

/** Read the folded (`>`) or literal (`|`) body of a block scalar. */
function readBlockScalar(bodyLines: string[], header: string): string {
  const style = header[0];
  const chomp = header.slice(1).replace(/[0-9]/g, "");
  const indents = bodyLines
    .filter((line) => line.trim() !== "")
    .map((line) => /^\s*/.exec(line)![0].length);
  const indent = indents.length > 0 ? Math.min(...indents) : 0;
  const dedented = bodyLines.map((line) => line.slice(Math.min(indent, line.length)));

  let value = style === "|" ? dedented.join("\n") : foldLines(dedented);
  if (chomp === "-") value = value.replace(/\n+$/, "");
  else if (chomp === "") value = value.replace(/\n*$/, "\n");
  return value;
}

/** YAML folded style: a single line break folds to a space, a blank line to a newline. */
function foldLines(lines: string[]): string {
  const keepBlank = lines.filter((line) => line.trim() !== "");
  if (keepBlank.length === 0) return lines.length > 0 ? "\n" : "";
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.trim() === "") {
      paragraphs.push(current.join(" "));
      current = [];
      continue;
    }
    current.push(line.trim());
  }
  paragraphs.push(current.join(" "));
  return paragraphs.join("\n");
}

export function parseFrontmatter(raw: string): ParsedSkillFile {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw.trim() };

  const meta: Record<string, string> = {};
  for (const entry of parseFrontmatterEntries(match[1].split("\n"))) {
    meta[entry.key] = entry.value;
  }

  return { meta, body: match[3].trim() };
}

function yamlDoubleQuoted(value: string): string {
  return JSON.stringify(value);
}

export type FrontmatterUpdate = string | number | undefined;

/**
 * Rewrite selected top-level frontmatter keys in place.
 *
 * Patching a skill must not strip metadata the extension does not model —
 * `license`, `allowed-tools`, nested `metadata`, `disable-model-invocation` —
 * and it must not turn a folded `description: >-` into the literal string
 * `">-"`. Everything outside the requested keys therefore stays byte-identical
 * (including key order and block scalars); only the edited keys are re-emitted
 * as quoted one-liners. Passing `undefined` deletes a key.
 *
 * Returns an error instead of a lossy write when the file has no frontmatter
 * block or the block never closes.
 */
export function rewriteFrontmatter(
  raw: string,
  updates: Record<string, FrontmatterUpdate>,
  body?: string,
): { raw: string } | { error: string } {
  const trimmedStart = raw.replace(/^\uFEFF/, "");
  if (!trimmedStart.startsWith("---")) {
    return { error: "Skill file has no YAML frontmatter block, so editing it would drop or invent metadata." };
  }

  const match = trimmedStart.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)([\s\S]*)$/);
  if (!match) {
    return { error: "Skill file's YAML frontmatter block never closes, so it cannot be rewritten without guessing." };
  }

  const lines = match[1].split("\n");
  const entries = parseFrontmatterEntries(lines);
  const replacements = new Map<number, { end: number; text: string }>();
  const appended: string[] = [];

  for (const [key, value] of Object.entries(updates)) {
    const entry = entries.find((candidate) => candidate.key === key);
    if (value === undefined) {
      if (entry) replacements.set(entry.start, { end: entry.end, text: "" });
      continue;
    }
    const text = typeof value === "number" ? `${key}: ${value}` : `${key}: ${yamlDoubleQuoted(value)}`;
    if (entry) replacements.set(entry.start, { end: entry.end, text });
    else appended.push(text);
  }

  const rewritten: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const replacement = replacements.get(i);
    if (!replacement) {
      rewritten.push(lines[i]);
      continue;
    }
    if (replacement.text) rewritten.push(replacement.text);
    i = replacement.end - 1;
  }

  const frontmatter = [...rewritten, ...appended].join("\n");
  return { raw: `---\n${frontmatter}\n---${match[2] || "\n"}${body ?? match[3]}` };
}

export function formatFrontmatter(doc: Pick<SkillDocument, "name" | "displayName" | "description" | "version" | "created" | "updated" | "body">): string {
  const lines = [
    "---",
    `name: ${yamlDoubleQuoted(doc.name)}`,
    `description: ${yamlDoubleQuoted(doc.description)}`,
    `version: ${doc.version}`,
    `created: ${yamlDoubleQuoted(doc.created)}`,
    `updated: ${yamlDoubleQuoted(doc.updated)}`,
  ];

  if (doc.displayName && doc.displayName.trim() && doc.displayName.trim() !== doc.name) {
    lines.push(`display_name: ${yamlDoubleQuoted(doc.displayName.trim())}`);
  }

  lines.push("---", doc.body);
  return lines.join("\n");
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .replace(/--+/g, "-")
    .slice(0, 64);
}

export function today(): string {
  return new Date().toISOString().split("T")[0];
}

const SKILL_SIMILARITY_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in", "into", "is", "it",
  "of", "on", "or", "that", "the", "this", "to", "use", "using", "with", "workflow", "procedure", "step",
  "steps", "guide", "skill", "skills", "repo", "project",
]);

export function tokenizeForSimilarity(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 1 && !SKILL_SIMILARITY_STOP_WORDS.has(token));
}

export function jaccardSimilarity(a: string[], b: string[]): number {
  const aSet = new Set(a);
  const bSet = new Set(b);
  if (aSet.size === 0 || bSet.size === 0) return 0;

  let intersection = 0;
  for (const token of aSet) {
    if (bSet.has(token)) intersection++;
  }

  const union = new Set([...aSet, ...bSet]).size;
  return union === 0 ? 0 : intersection / union;
}

export function buildSkillId(scope: SkillScope, slug: string, projectName?: string | null): string {
  return scope === "project" ? `project:${projectName ?? ""}:${slug}` : `global:${slug}`;
}

export function parseSkillId(skillId: string): { scope: SkillScope; projectName?: string; slug: string } | null {
  if (skillId.startsWith("global:")) {
    return { scope: "global", slug: skillId.slice("global:".length) };
  }

  if (skillId.startsWith("project:")) {
    const rest = skillId.slice("project:".length);
    const idx = rest.indexOf(":");
    if (idx <= 0 || idx === rest.length - 1) return null;
    return {
      scope: "project",
      projectName: rest.slice(0, idx),
      slug: rest.slice(idx + 1),
    };
  }

  return null;
}

export async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
