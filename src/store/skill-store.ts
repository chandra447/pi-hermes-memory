/**
 * SkillStore — procedural memory stored as Pi-native skills.
 *
 * Global skills live in ~/.pi/agent/pi-hermes-memory/skills/<slug>/SKILL.md.
 * Project skills live in ~/.pi/agent/<projectsMemoryDir>/<project>/skills/<slug>/SKILL.md,
 * or in <worktreeTop>/.agents/skills/<slug>/SKILL.md when projectSkillsLocation
 * is "repo" (read and written only while Pi trusts the project).
 */

import * as fs from "node:fs/promises";
import type { Stats } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { measureLifecycle } from "../lifecycle-timing.ts";
import { scanContent } from "./content-scanner.ts";
import { canonicalStoragePath } from "./canonical-storage-path.ts";
import { withMarkdownMutationLock } from "./markdown-mutation-lock.ts";
import {
  buildSkillId,
  exists,
  formatFrontmatter,
  jaccardSimilarity,
  parseFrontmatter,
  parseSkillId,
  rewriteFrontmatter,
  slugify,
  today,
  tokenizeForSimilarity,
} from "./skill-utils.ts";
import type { SkillDocument, SkillIndex, SkillResult, SkillScope } from "../types.ts";
import { AGENT_ROOT } from "../paths.ts";

interface SkillStoreOptions {
  /** Where this extension writes global skills. Never Pi's own root. */
  globalSkillsDir?: string;
  /** Pi's global skills root, consulted read-only to refuse shadowed writes. */
  piGlobalSkillsDir?: string;
  projectSkillsDir?: string | null;
  /** Additional project read roots scanned after the write root (e.g. the home store in repo mode). */
  projectReadDirs?: string[];
  projectName?: string | null;
  legacySkillsDir?: string;
  migrationSentinelPath?: string;
  /**
   * Parent directory for the shared skill lock database. Production binds this
   * to the agent root, never a configurable memory directory that may live in
   * a repository. Defaults to the global skills directory's parent.
   */
  lockBaseDir?: string;
}

interface ProjectContextSnapshot {
  projectName: string | null;
  projectSkillsDir: string | null;
  projectReadDirs: string[];
  repoWriteBoundary: string | null;
}

/** Extra context for the project roots bound by `setProjectContext`. */
export interface ProjectContextOptions {
  /**
   * Human labels for project roots, keyed by `path.resolve(root)`. Used in
   * conflict messages so a repo copy and a home-store copy of the same slug are
   * distinguishable.
   */
  rootLabels?: Record<string, string>;
  /**
   * Whether `ensureDiscoveredRoots` may create the write root at session start.
   * False for the repo root: its mere existence makes Pi ask to trust the
   * project, and an empty `<repo>/.agents/skills` gives the user nothing to trust.
   */
  createWriteRootOnStart?: boolean;
  /**
   * Repo mode only (the write root is the repo's `.agents/skills`): the worktree
   * top writes must stay inside, and whether Pi has trusted the project. A
   * project Pi has not trusted may not be written at all, because the skills
   * would neither load nor be approved by the user — and the repo root is
   * withheld from reads too, so its skills cannot reach the model through
   * `skill_manage` view/list or `/skills` either.
   */
  repoWriteRoot?: { boundary: string; trusted: boolean } | null;
}

interface SkillLocation {
  skillId: string;
  scope: SkillScope;
  slug: string;
  fileName: string;
  path: string;
  projectName?: string;
}

export interface LegacySkillMigrationResult {
  migrated: number;
  skipped: number;
  warnings: string[];
}

const LIST_SECTIONS = new Set(["procedure", "pitfalls", "verification"]);

function normalizeSectionName(section: string): string {
  return section.replace(/^#+\s*/, "").trim();
}

function isExactSectionHeader(line: string, section: string): boolean {
  const heading = line.trim().match(/^##\s+(.+?)\s*$/);
  if (!heading) return false;
  return heading[1].trim().toLowerCase() === section.trim().toLowerCase();
}

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await fs.lstat(target);
  } catch {
    return null;
  }
}

/**
 * realpath of the nearest existing ancestor of `target`, with the not-yet-
 * existing segments appended. Lets a containment check run *before* anything
 * is created: a symlinked ancestor (`.agents -> ../outside`) is resolved even
 * when the root itself does not exist yet, which a plain `path.resolve`
 * would miss.
 */
async function realpathNearestExisting(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const missing: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function isPathInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + path.sep);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Write a file through a temporary sibling and rename. The temporary file is
 * removed whenever the write or rename fails so a partial write never leaves
 * debris beside the destination.
 */
export async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tempFile = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  let committed = false;
  try {
    await fs.writeFile(tempFile, content, "utf-8");
    await fs.rename(tempFile, filePath);
    committed = true;
  } finally {
    if (!committed) await fs.unlink(tempFile).catch(() => {});
  }
}

function looksLikeJsonArray(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]");
}

function looksLikeJsonObject(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.startsWith("{") && trimmed.endsWith("}");
}

function formatPatchList(section: string, items: string[]): string {
  const cleaned = items.map((item) => item.trim()).filter(Boolean);
  if (cleaned.length === 0) return "";
  const key = section.trim().toLowerCase();
  if (key === "pitfalls") {
    return cleaned.map((item) => `- ${item.replace(/^[-*]\s+/, "")}`).join("\n");
  }
  // Procedure / Verification default to ordered steps.
  return cleaned
    .map((item, index) => `${index + 1}. ${item.replace(/^\d+\.\s+/, "").replace(/^[-*]\s+/, "")}`)
    .join("\n");
}

/**
 * Normalize/validate free-form patch content so LLM format drift cannot wipe
 * or splice skill sections. Coerces JSON string arrays into Markdown lists for
 * list-shaped sections and rejects empty / object / header-injecting payloads.
 */
export function normalizeSkillPatchContent(
  section: string,
  rawContent: string,
): { content: string } | { error: string } {
  const sectionName = normalizeSectionName(section);
  if (!sectionName) {
    return { error: "section is required for patch." };
  }

  let content = typeof rawContent === "string" ? rawContent.trim() : "";
  if (!content) {
    return {
      error: "New content is required for patch. Prefer structured fields (procedure_steps, pitfalls, verification_steps, when_to_use) over free-form content.",
    };
  }

  if (looksLikeJsonObject(content)) {
    return {
      error: "Patch content looks like a JSON object. Provide Markdown section body or a string array via structured fields.",
    };
  }

  if (looksLikeJsonArray(content)) {
    try {
      const parsed: unknown = JSON.parse(content);
      if (!Array.isArray(parsed)) {
        return { error: "Patch content looks like JSON but is not a string array." };
      }
      const items = parsed
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean);
      if (items.length === 0) {
        return { error: "Patch content JSON array must contain non-empty strings." };
      }
      const key = sectionName.toLowerCase();
      if (key === "when to use") {
        content = items.join("\n\n");
      } else if (LIST_SECTIONS.has(key)) {
        content = formatPatchList(sectionName, items);
      } else {
        content = items.map((item) => `- ${item}`).join("\n");
      }
    } catch {
      return {
        error: "Patch content looks like a JSON array but could not be parsed. Use Markdown or structured string[] fields.",
      };
    }
  }

  // Reject payloads that would inject extra ## sections mid-body.
  if (/^#{1,6}\s+\S/m.test(content)) {
    return {
      error: "Patch content must not include Markdown section headers (## ...). Patch only the body of the target section.",
    };
  }

  if (!content.trim()) {
    return { error: "New content is required for patch." };
  }

  return { content: content.trim() };
}


export class SkillStore {
  private globalSkillsDir: string;
  private piGlobalSkillsDir: string;
  private projectSkillsDir: string | null;
  private projectReadDirs: string[];
  private projectName: string | null;
  private projectRootLabels: Record<string, string>;
  private createProjectWriteRootOnStart: boolean;
  private repoWriteBoundary: string | null;
  private repoWriteTrusted: boolean;
  private legacySkillsDir: string;
  private migrationSentinelPath: string;
  private lockBaseDir: string;

  constructor(options: SkillStoreOptions = {}) {
    const agentRoot = AGENT_ROOT;
    this.globalSkillsDir = options.globalSkillsDir ?? path.join(agentRoot, "pi-hermes-memory", "skills");
    this.lockBaseDir = options.lockBaseDir ?? path.dirname(this.globalSkillsDir);
    this.piGlobalSkillsDir = options.piGlobalSkillsDir ?? path.join(agentRoot, "skills");
    this.projectSkillsDir = options.projectSkillsDir ?? null;
    this.projectReadDirs = options.projectReadDirs ?? [];
    this.projectName = options.projectName ?? null;
    this.projectRootLabels = {};
    this.createProjectWriteRootOnStart = true;
    this.repoWriteBoundary = null;
    this.repoWriteTrusted = true;
    this.legacySkillsDir = options.legacySkillsDir ?? path.join(agentRoot, "memory", "skills");
    this.migrationSentinelPath = options.migrationSentinelPath
      ?? path.join(agentRoot, "pi-hermes-memory", ".skills-migrated-to-extension-storage");
  }

  getGlobalSkillsDir(): string {
    return this.globalSkillsDir;
  }

  /**
   * Pi's own global skills root. Read-only from here: we never create, patch,
   * or delete inside it. It is consulted solely to refuse writes that Pi would
   * silently shadow (see `findShadowingPiGlobalSkill`).
   */
  getPiGlobalSkillsDir(): string {
    return this.piGlobalSkillsDir;
  }

  getProjectSkillsDir(): string | null {
    return this.projectSkillsDir;
  }

  getProjectName(): string | null {
    return this.projectName;
  }

  /**
   * Bind the active project. `projectSkillsDir` is the **write root** — where
   * `create` places new project skills. `projectReadDirs` are additional roots
   * scanned for view/patch/update/delete/list (e.g. the home store when the
   * write root is the repository), so skills written under a previous location
   * stay manageable without a forced migration. The write root is always
   * scanned first, so on a same-slug conflict its copy wins — except in repo
   * mode while the project is untrusted, when the repo write root is not
   * scanned at all (see `collectLocations`).
   */
  setProjectContext(
    projectName: string | null,
    projectSkillsDir: string | null,
    projectReadDirs: string[] = [],
    options: ProjectContextOptions = {},
  ): void {
    this.projectName = projectName;
    this.projectSkillsDir = projectSkillsDir;
    this.projectReadDirs = projectReadDirs;
    this.projectRootLabels = options.rootLabels ?? {};
    this.createProjectWriteRootOnStart = options.createWriteRootOnStart ?? true;
    this.repoWriteBoundary = options.repoWriteRoot?.boundary ?? null;
    this.repoWriteTrusted = options.repoWriteRoot?.trusted ?? true;
  }

  async ensureDiscoveredRoots(): Promise<void> {
    await fs.mkdir(this.globalSkillsDir, { recursive: true });
    if (this.projectSkillsDir && this.createProjectWriteRootOnStart) {
      await fs.mkdir(this.projectSkillsDir, { recursive: true });
    }
  }

  async migrateLegacySkills(): Promise<LegacySkillMigrationResult> {
    return measureLifecycle("skills.migrate-legacy", async () => {
      const result: LegacySkillMigrationResult = { migrated: 0, skipped: 0, warnings: [] };

      try {
        // Steady state and empty installs must not pay for a lock database:
        // only enter the migration lock when there is real migration work.
        const flatFiles = await this.listFlatMarkdownFiles();
        const sentinelExists = await exists(this.migrationSentinelPath);
        const legacyPending = !sentinelExists && await exists(this.legacySkillsDir);
        if (flatFiles.length === 0 && !legacyPending) {
          if (!sentinelExists) {
            await writeFileAtomically(this.migrationSentinelPath, `${new Date().toISOString()}\n`);
          }
          return result;
        }

        await this.withScopedSkillLock("migration", async () => {
          // Re-check inside the lock: a concurrent session may have finished.
          // Flat files are always normalized, even when the sentinel exists.
          await this.migrateFlatMarkdownInGlobalSkillsDir(result);
          if (await exists(this.migrationSentinelPath)) return;

          // Only this migration's own warnings may hold back its sentinel — a
          // permanently shadowed skill reported above must not make it retry forever.
          const warningsBefore = result.warnings.length;
          await this.migrateLegacyMarkdownSkills(result);
          if (result.warnings.length === warningsBefore) {
            await writeFileAtomically(this.migrationSentinelPath, `${new Date().toISOString()}\n`);
          }
        });
      } catch (error) {
        // A thrown migration or lock failure must not write the sentinel, so a
        // later run retries; session startup stays non-fatal.
        result.warnings.push(`Skill migration did not complete: ${errorMessage(error)}`);
      }

      return result;
    });
  }

  private async listFlatMarkdownFiles(): Promise<string[]> {
    if (!await exists(this.globalSkillsDir)) return [];
    const files = await fs.readdir(this.globalSkillsDir);
    return files
      .filter((file) => file.endsWith(".md") && file !== "SKILL.md")
      .sort();
  }

  private async migrateLegacyMarkdownSkills(result: LegacySkillMigrationResult): Promise<void> {
    if (!await exists(this.legacySkillsDir)) return;

    const files = (await fs.readdir(this.legacySkillsDir))
      .filter((file) => file.endsWith(".md"))
      .sort();

    for (const file of files) {
      const legacyPath = path.join(this.legacySkillsDir, file);
      try {
        const raw = await fs.readFile(legacyPath, "utf-8");
        const parsed = parseFrontmatter(raw);
        const fallbackSlug = slugify(path.basename(file, ".md"));
        const slug = slugify(parsed.meta.name || fallbackSlug);
        if (!slug) {
          result.skipped++;
          continue;
        }

        const targetPath = path.join(this.globalSkillsDir, slug, "SKILL.md");
        if (await exists(targetPath)) {
          result.skipped++;
          continue;
        }

        const skillDoc = {
          name: slug,
          displayName: parsed.meta.display_name?.trim() || parsed.meta.name?.trim() || undefined,
          description: parsed.meta.description?.trim() || `Migrated legacy skill: ${slug}`,
          version: Number.parseInt(parsed.meta.version || "1", 10) || 1,
          created: parsed.meta.created || today(),
          updated: parsed.meta.updated || today(),
          body: parsed.body || `# ${slug}\n`,
        };

        await this.withSkillLock(targetPath, async () => {
          if (await exists(targetPath)) {
            result.skipped++;
            return;
          }
          await fs.mkdir(path.dirname(targetPath), { recursive: true });
          await writeFileAtomically(targetPath, formatFrontmatter(skillDoc));
          result.migrated++;
        });
      } catch (error) {
        result.warnings.push(`${file}: ${errorMessage(error)}`);
      }
    }
  }

  private async migrateFlatMarkdownInGlobalSkillsDir(result: LegacySkillMigrationResult): Promise<void> {
    const files = await this.listFlatMarkdownFiles();

    for (const file of files) {
      const legacyPath = path.join(this.globalSkillsDir, file);
      try {
        // Discover the destination lock target from a provisional read; the
        // authoritative read happens again under both the source and the
        // destination locks so a concurrent patch cannot be overwritten.
        const fallbackSlug = slugify(path.basename(file, ".md"));
        let provisionalSlug = fallbackSlug;
        try {
          const probe = parseFrontmatter(await fs.readFile(legacyPath, "utf-8"));
          provisionalSlug = slugify(probe.meta.name || fallbackSlug);
        } catch {
          // Unreadable source: lock the fallback destination and report the
          // read failure inside the lock, preserving retry behavior.
        }
        const provisionalTarget = provisionalSlug
          ? path.join(this.globalSkillsDir, provisionalSlug, "SKILL.md")
          : null;
        const lockPaths = provisionalTarget ? [legacyPath, provisionalTarget] : [legacyPath];

        await this.withSkillLocks(lockPaths, async () => {
          const raw = await fs.readFile(legacyPath, "utf-8");
          const parsed = parseFrontmatter(raw);
          const slug = slugify(parsed.meta.name || fallbackSlug);
          if (!slug) {
            result.skipped++;
            return;
          }

          const targetPath = path.join(this.globalSkillsDir, slug, "SKILL.md");
          if (targetPath !== provisionalTarget) {
            result.warnings.push(`${file}: skill destination changed during migration; retrying later`);
            return;
          }

          if (await exists(targetPath)) {
            await fs.rm(legacyPath, { force: true });
            result.skipped++;
            return;
          }

          const skillDoc = {
            name: slug,
            displayName: parsed.meta.display_name?.trim() || parsed.meta.name?.trim() || undefined,
            description: parsed.meta.description?.trim() || `Migrated legacy skill: ${slug}`,
            version: Number.parseInt(parsed.meta.version || "1", 10) || 1,
            created: parsed.meta.created || today(),
            updated: parsed.meta.updated || today(),
            body: parsed.body || `# ${slug}\n`,
          };

          await fs.mkdir(path.dirname(targetPath), { recursive: true });
          await writeFileAtomically(targetPath, formatFrontmatter(skillDoc));
          await fs.rm(legacyPath, { force: true });
          result.migrated++;
        });
      } catch (error) {
        result.warnings.push(`${file}: ${errorMessage(error)}`);
      }
    }
  }

  /**
   * Is `slug` already claimed by a skill in Pi's own global root?
   *
   * Pi keys skills by name, first-loaded wins, and `~/.pi/agent/skills/` is
   * auto-discovered at higher precedence than anything an extension contributes
   * via `resources_discover`. A global skill we write under a name that also
   * exists there is never the copy Pi loads, so the write succeeds on disk and
   * changes nothing about the agent's behaviour — silent write-loss (#125).
   *
   * Callers refuse the write and name both paths instead, which makes the
   * shadowed state impossible to create rather than merely reported after the
   * fact. Returns the shadowing path, or null when the name is free.
   */
  private async findShadowingPiGlobalSkill(slug: string): Promise<string | null> {
    if (path.resolve(this.piGlobalSkillsDir) === path.resolve(this.globalSkillsDir)) return null;
    const candidate = path.join(this.piGlobalSkillsDir, slug, "SKILL.md");
    return await exists(candidate) ? candidate : null;
  }

  async loadIndex(scope?: SkillScope): Promise<SkillIndex[]> {
    const locations = await this.collectLocations(scope);
    const skills: SkillIndex[] = [];

    for (const location of locations) {
      const doc = await this.readLocation(location);
      if (doc) skills.push(this.toIndex(doc));
    }

    return skills.sort((a, b) => {
      if (a.updated !== b.updated) return b.updated.localeCompare(a.updated);
      if (a.created !== b.created) return b.created.localeCompare(a.created);
      if (a.scope !== b.scope) return a.scope.localeCompare(b.scope);
      return (a.displayName || a.name).localeCompare(b.displayName || b.name);
    });
  }

  async loadSkill(skillId: string): Promise<SkillDocument | null> {
    const location = await this.findLocationById(skillId);
    if (!location) return null;
    return this.readLocation(location);
  }

  async create(name: string, description: string, body: string, scope?: SkillScope): Promise<SkillResult> {
    name = name.trim();
    description = description.trim();
    body = body.trim();

    if (!name) return { success: false, error: "Skill name is required." };
    if (!description) return { success: false, error: "Skill description is required." };
    if (!body) return { success: false, error: "Skill body is required." };

    const scanError = scanContent(`${name} ${description} ${body}`);
    if (scanError) return { success: false, error: scanError };

    const slug = slugify(name);
    if (!slug) return { success: false, error: "Skill name produces empty slug." };

    const resolvedScope = this.resolveScope(scope, name, description, body);
    const root = this.getScopeRoot(resolvedScope);
    if (!root) {
      return { success: false, error: "Project skills require an active project." };
    }

    const skillId = buildSkillId(resolvedScope, slug, this.projectName);

    // In repo mode the write root is the repository's own `.agents/skills`, and
    // Pi loads it only after the project is trusted. Writing without trust
    // would create a skill the agent never sees, so refuse before acquiring a
    // lock or touching the repository.
    const untrusted = resolvedScope === "project" ? this.untrustedRepoRefusal() : null;
    if (untrusted) return { success: false, error: untrusted };

    const filePath = path.join(root, slug, "SKILL.md");
    const pinnedContext = this.captureProjectContext();
    try {
      return await this.withSkillLock(filePath, async () => {
        if (this.projectContextChanged(pinnedContext)) return this.projectChangedResult("create", slug);
        // Trust can be revoked while this create waits for its lock.
        const untrustedNow = resolvedScope === "project" ? this.untrustedRepoRefusal() : null;
        if (untrustedNow) return { success: false, error: untrustedNow };

        const existing = await this.findLocationById(skillId);
        if (existing) return this.duplicateSkillResult(slug, skillId);

        if (resolvedScope === "global") {
          const similarSkillIds = await this.findSimilarGlobalSkillIds(slug, description);
          if (similarSkillIds.length > 0) {
            const targetId = similarSkillIds[0];
            return {
              success: false,
              error: `A similar global skill already exists (${targetId}). Enhance the existing skill with new learnings/failures using 'patch' or 'update' instead of creating a duplicate.`,
              conflictType: "similar",
              similarSkillIds,
              suggestedAction: "patch",
            };
          }

          const collidingNameSkillIds = await this.findNameCollisionGlobalSkillIds(slug, description);
          if (collidingNameSkillIds.length > 0) {
            const targetId = collidingNameSkillIds[0];
            return {
              success: false,
              error: `A near-name global skill already exists (${targetId}) but with different intent. Use a clearer differentiated name for the new skill, or patch/update the existing skill if the intent is actually the same.`,
              conflictType: "name-collision",
              similarSkillIds: collidingNameSkillIds,
              suggestedAction: "rename",
            };
          }

          const shadowedBy = await this.findShadowingPiGlobalSkill(slug);
          if (shadowedBy) {
            return {
              success: false,
              error: `Pi already loads a global skill named '${slug}' from ${shadowedBy}. `
                + `Pi keys skills by name and loads its own root first, so a skill written to `
                + `${path.join(this.globalSkillsDir, slug, "SKILL.md")} would never be the copy in effect. `
                + `Choose a different name, or edit ${shadowedBy} directly.`,
              conflictType: "name-collision",
              suggestedAction: "rename",
            };
          }
        }

        // Anything already sitting at `<root>/<slug>` claims the destination. Only
        // a discoverable SKILL.md used to block the write, so a symlink or a stale
        // directory made `create` write through it (potentially outside the repo).
        const prepared = await this.prepareWriteDirectory(root, slug);
        if ("error" in prepared) {
          return {
            success: false,
            error: `Cannot create '${slug}' as a ${resolvedScope} skill: ${prepared.error}. Remove or rename it before saving a skill there.`,
            conflictType: "duplicate",
          };
        }

        const targetPath = path.join(prepared.dir, "SKILL.md");
        const displayName = name;
        const storedName = slug;
        const stamp = today();
        await writeFileAtomically(targetPath, formatFrontmatter({
          name: storedName,
          displayName,
          description,
          version: 1,
          created: stamp,
          updated: stamp,
          body,
        }));

        return {
          success: true,
          message: `Skill '${displayName}' created as a ${resolvedScope} skill.`,
          fileName: path.basename(targetPath),
          skillId,
          scope: resolvedScope,
          path: targetPath,
        };
      });
    } catch (error) {
      return { success: false, error: this.mutationLockFailure("create", skillId, error) };
    }
  }

  /**
   * Rewrite a skill file in place, changing only the named frontmatter keys and
   * the body.
   *
   * A skill can be hand-written, so keys this extension does not model
   * (`license`, `allowed-tools`, nested `metadata`, `disable-model-invocation`)
   * must survive an edit. Re-serializing the whole frontmatter from the parsed
   * fields dropped them; this rewrites only the keys that change and keeps the
   * rest byte-identical. Files whose frontmatter cannot be parsed are refused
   * instead of silently flattened.
   */
  private async rewriteSkillFile(
    doc: SkillDocument,
    updates: Record<string, string | number | undefined>,
    body: string,
  ): Promise<{ path: string } | { error: string }> {
    let raw: string;
    try {
      raw = await fs.readFile(doc.path, "utf-8");
    } catch (error) {
      return { error: `Cannot read ${doc.path}: ${error instanceof Error ? error.message : String(error)}` };
    }

    const rewritten = rewriteFrontmatter(raw, { created: doc.created, ...updates }, body);
    if ("error" in rewritten) {
      // No frontmatter block at all: there is no metadata to lose, so give the
      // file the store's own block. A block that never closes is ambiguous and
      // refused instead.
      if (raw.replace(/^\uFEFF/, "").trimStart().startsWith("---")) {
        return { error: `${rewritten.error} Refusing to rewrite ${doc.path}.` };
      }
      await writeFileAtomically(doc.path, formatFrontmatter({
        name: doc.name,
        displayName: doc.displayName,
        description: typeof updates.description === "string" ? updates.description : doc.description,
        version: typeof updates.version === "number" ? updates.version : doc.version,
        created: doc.created,
        updated: typeof updates.updated === "string" ? updates.updated : doc.updated,
        body,
      }));
      return { path: doc.path };
    }

    await writeFileAtomically(doc.path, rewritten.raw);
    return { path: doc.path };
  }

  async patch(skillId: string, section: string, newContent: string): Promise<SkillResult> {
    const sectionName = normalizeSectionName(section);
    if (!sectionName) return { success: false, error: "section is required for patch." };

    const normalized = normalizeSkillPatchContent(sectionName, newContent);
    if ("error" in normalized) return { success: false, error: normalized.error };
    const content = normalized.content;

    const scanError = scanContent(content);
    if (scanError) return { success: false, error: scanError };

    const resolved = await this.resolveMutableLocation(skillId);
    if ("error" in resolved) return { success: false, error: resolved.error };
    const { location } = resolved;
    const pinnedContext = this.captureProjectContext();

    try {
      return await this.withSkillLock(location.path, async () => {
        if (this.projectContextChanged(pinnedContext)) return this.projectChangedResult("update", skillId);
        const untrustedNow = this.repoRootMutationRefusal(location.path);
        if (untrustedNow) return { success: false, error: untrustedNow };
        const doc = await this.readLocation(location);
        if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };

        const untrusted = this.repoRootMutationRefusal(doc.path);
        if (untrusted) return { success: false, error: untrusted };

        const sectionHeader = `## ${sectionName}`;
        const lines = doc.body.split("\n");
        let found = false;
        const result: string[] = [];

        for (let i = 0; i < lines.length; i++) {
          if (isExactSectionHeader(lines[i], sectionName)) {
            result.push(sectionHeader);
            // Preserve multi-line body as discrete lines so later headers stay exact.
            for (const bodyLine of content.split("\n")) {
              result.push(bodyLine);
            }
            found = true;
            i++;
            while (i < lines.length && !lines[i].trim().startsWith("## ")) i++;
            if (i < lines.length) result.push(lines[i]);
          } else {
            result.push(lines[i]);
          }
        }

        if (!found) {
          if (result.length > 0 && result[result.length - 1] !== "") result.push("");
          result.push(sectionHeader);
          for (const bodyLine of content.split("\n")) {
            result.push(bodyLine);
          }
        }

        const written = await this.rewriteSkillFile(doc, {
          version: doc.version + 1,
          updated: today(),
        }, result.join("\n").trim());
        if ("error" in written) return { success: false, error: written.error };

        return {
          success: true,
          message: `Skill '${doc.displayName || doc.name}' section '${sectionName}' updated.`,
          fileName: doc.fileName,
          skillId: doc.skillId,
          scope: doc.scope,
          path: doc.path,
        };
      });
    } catch (error) {
      return { success: false, error: this.mutationLockFailure("update", skillId, error) };
    }
  }

  async edit(skillId: string, description: string, body: string): Promise<SkillResult> {
    description = description.trim();
    body = body.trim();

    if (!description && !body) {
      return { success: false, error: "At least one of description or body is required." };
    }

    const resolved = await this.resolveMutableLocation(skillId);
    if ("error" in resolved) return { success: false, error: resolved.error };
    const { location } = resolved;
    const pinnedContext = this.captureProjectContext();

    try {
      return await this.withSkillLock(location.path, async () => {
        if (this.projectContextChanged(pinnedContext)) return this.projectChangedResult("update", skillId);
        const untrustedNow = this.repoRootMutationRefusal(location.path);
        if (untrustedNow) return { success: false, error: untrustedNow };
        const doc = await this.readLocation(location);
        if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };

        const untrusted = this.repoRootMutationRefusal(doc.path);
        if (untrusted) return { success: false, error: untrusted };

        const newDescription = description || doc.description;
        const newBody = body || doc.body;
        const scanError = scanContent(`${newDescription} ${newBody}`);
        if (scanError) return { success: false, error: scanError };

        const written = await this.rewriteSkillFile(doc, {
          description: newDescription,
          version: doc.version + 1,
          updated: today(),
        }, newBody);
        if ("error" in written) return { success: false, error: written.error };

        return {
          success: true,
          message: `Skill '${doc.displayName || doc.name}' updated.`,
          fileName: doc.fileName,
          skillId: doc.skillId,
          scope: doc.scope,
          path: doc.path,
        };
      });
    } catch (error) {
      return { success: false, error: this.mutationLockFailure("update", skillId, error) };
    }
  }

  async move(skillId: string, targetScope: SkillScope): Promise<SkillResult> {
    const resolved = await this.resolveMutableLocation(skillId);
    if ("error" in resolved) return { success: false, error: resolved.error };
    const { location } = resolved;

    // A target trust refusal must land before locking. A same-scope move is a
    // no-op, so only gate when the scope would actually change.
    if (targetScope !== location.scope) {
      const targetUntrusted = targetScope === "project" ? this.untrustedRepoRefusal() : null;
      if (targetUntrusted) return { success: false, error: targetUntrusted };
    }

    // Lock both endpoints so a concurrent create/move/delete of the destination
    // cannot race the recheck inside the lock. The helpers sort and dedupe the
    // canonical identities, so opposite moves cannot deadlock.
    const parsedForLock = parseSkillId(skillId);
    const pinnedContext = this.captureProjectContext();
    const targetRootForLock = this.getScopeRoot(targetScope);
    const targetPathForLock = parsedForLock && targetRootForLock
      ? path.join(targetRootForLock, parsedForLock.slug, "SKILL.md")
      : null;
    const lockPaths = targetPathForLock ? [location.path, targetPathForLock] : [location.path];

    try {
      return await this.withSkillLocks(lockPaths, async () => {
        if (this.projectContextChanged(pinnedContext)) return this.projectChangedResult("move", skillId);
        if (location.scope !== targetScope) {
          const untrustedNow = this.isInRepoWriteRoot(location.path) || targetScope === "project"
            ? this.untrustedRepoRefusal()
            : null;
          if (untrustedNow) return { success: false, error: untrustedNow };
        }
        const doc = await this.readLocation(location);
        if (!doc) {
          const hidden = await this.hiddenRepoSkillRefusal(skillId);
          return { success: false, error: hidden ?? `Skill '${skillId}' not found.` };
        }

        const parsed = parseSkillId(skillId);
        if (!parsed) return { success: false, error: `Skill '${skillId}' is invalid.` };

        if (doc.scope === targetScope) {
          return {
            success: true,
            message: `Skill '${doc.displayName || doc.name}' is already ${targetScope}.`,
            fileName: doc.fileName,
            skillId: doc.skillId,
            scope: doc.scope,
            path: doc.path,
          };
        }

        // Either end of a move can touch the repo write root: the target in repo
        // mode, the source when the skill already lives there. Both are gated.
        const untrusted = this.isInRepoWriteRoot(doc.path) || targetScope === "project"
          ? this.untrustedRepoRefusal()
          : null;
        if (untrusted) return { success: false, error: untrusted };

        const targetRoot = targetRootForLock;
        if (!targetRoot) {
          return { success: false, error: "Project skills require an active project." };
        }

        const targetSkillId = buildSkillId(targetScope, parsed.slug, pinnedContext.projectName);
        const targetPath = targetPathForLock ?? path.join(targetRoot, parsed.slug, "SKILL.md");

        // A target scope can have several roots (repo write root + read-only home
        // store in repo mode). Only checking the write root would let a move
        // silently shadow a home-stored skill of the same slug, because the write
        // root wins the de-duplication in collectLocations() (#329).
        const existingTarget = await this.findLocationById(targetSkillId);
        if (existingTarget && path.resolve(existingTarget.path) !== path.resolve(doc.path)) {
          const writeRoot = path.resolve(targetRoot);
          const existingRoot = path.resolve(this.rootContaining(existingTarget.path) ?? path.dirname(existingTarget.path));
          const existingWhere = this.labelForRoot(existingRoot) ?? `the project skills root ${existingRoot}`;
          const writeWhere = this.labelForRoot(writeRoot) ?? `the write root ${writeRoot}`;
          const advice = existingRoot === writeRoot
            ? (pinnedContext.projectReadDirs.length > 0
              ? `New ${targetScope} skills are written to ${writeWhere} (${writeRoot}), which wins over the other project roots for the same slug, so update or delete the existing skill instead of moving a second copy.`
              : "New skills of that scope are written there, so update or delete the existing skill instead of moving a second copy.")
            : `New ${targetScope} skills are written to ${writeWhere} (${writeRoot}), which wins over ${existingWhere} for the same slug, so a copy moved there would be invisible — update or delete the existing skill instead.`;
          return {
            success: false,
            // Naming the root makes a repo copy distinguishable from a home-store
            // copy; the advice names only actions this store actually offers.
            error: `Cannot move '${doc.displayName || doc.name}' to ${targetScope}: ${targetSkillId} already exists at ${existingTarget.path} in ${existingWhere}. ${advice}`,
            conflictType: "scope-conflict",
            similarSkillIds: [targetSkillId],
            suggestedAction: "update",
          };
        }

        if (targetScope === "global") {
          const similarSkillIds = await this.findSimilarGlobalSkillIds(parsed.slug, doc.description);
          if (similarSkillIds.length > 0) {
            const targetId = similarSkillIds[0];
            return {
              success: false,
              error: `Cannot move '${doc.displayName || doc.name}' to global: a similar global skill already exists (${targetId}).`,
              conflictType: "similar",
              similarSkillIds,
              suggestedAction: "patch",
            };
          }

          const collidingNameSkillIds = await this.findNameCollisionGlobalSkillIds(parsed.slug, doc.description);
          if (collidingNameSkillIds.length > 0) {
            const targetId = collidingNameSkillIds[0];
            return {
              success: false,
              error: `Cannot move '${doc.displayName || doc.name}' to global: a near-name global skill already exists (${targetId}) with different intent.`,
              conflictType: "name-collision",
              similarSkillIds: collidingNameSkillIds,
              suggestedAction: "rename",
            };
          }
        }

        const prepared = await this.prepareWriteDirectory(targetRoot, parsed.slug);
        if ("error" in prepared) {
          return {
            success: false,
            error: `Cannot move '${doc.displayName || doc.name}' to ${targetScope}: ${prepared.error}. Remove or rename it first.`,
            conflictType: "scope-conflict",
          };
        }

        // Same-filesystem move: use rename first for atomicity and to avoid duplicate windows.
        try {
          await fs.rename(doc.path, targetPath);

          if (path.basename(doc.path) === "SKILL.md") {
            await this.removeEmptyParents(path.dirname(doc.path), this.rootContaining(doc.path) ?? this.getScopeRoot(doc.scope));
          }

          return {
            success: true,
            message: `Skill '${doc.displayName || doc.name}' moved to ${targetScope}.`,
            fileName: path.basename(targetPath),
            skillId: targetSkillId,
            scope: targetScope,
            path: targetPath,
          };
        } catch (renameError) {
          const code = (renameError as NodeJS.ErrnoException)?.code;
          if (code !== "EXDEV") {
            // Remove the directory prepareWriteDirectory created; otherwise the
            // retry hits "already exists" on a directory holding nothing.
            await this.removeEmptyParents(path.dirname(targetPath), this.writeBoundaryFor(targetRoot));
            return {
              success: false,
              error: `Move to ${targetScope} failed before copy for skill '${skillId}'. Source path: ${doc.path}. Destination path: ${targetPath}. Error: ${renameError instanceof Error ? renameError.message : String(renameError)}`,
            };
          }
          // Cross-device fallback below.
        }

        // Cross-device fallback: copy then remove source. Copy the bytes rather
        // than re-formatting, so a hand-written skill keeps its frontmatter.
        const sourceRaw = await fs.readFile(doc.path, "utf-8");
        try {
          await writeFileAtomically(targetPath, sourceRaw);
        } catch (copyError) {
          await this.removeEmptyParents(path.dirname(targetPath), this.writeBoundaryFor(targetRoot));
          return {
            success: false,
            error: `Move to ${targetScope} failed while copying skill '${skillId}'. Source path: ${doc.path}. Destination path: ${targetPath}. Error: ${copyError instanceof Error ? copyError.message : String(copyError)}`,
          };
        }

        try {
          await fs.unlink(doc.path);
          if (path.basename(doc.path) === "SKILL.md") {
            await this.removeEmptyParents(path.dirname(doc.path), this.rootContaining(doc.path) ?? this.getScopeRoot(doc.scope));
          }
        } catch (error) {
          // Best-effort rollback: remove the destination copy if source removal fails,
          // so we do not silently leave duplicate skills across scopes.
          let rollbackFailed = false;
          try {
            await fs.unlink(targetPath);
            if (path.basename(targetPath) === "SKILL.md") {
              await this.removeEmptyParents(path.dirname(targetPath), this.getScopeRoot(targetScope));
            }
          } catch {
            rollbackFailed = true;
          }

          return {
            success: false,
            error: rollbackFailed
              ? `Move to ${targetScope} failed while removing source skill '${skillId}', and rollback also failed. Source path: ${doc.path}. Destination path: ${targetPath}. Error: ${error instanceof Error ? error.message : String(error)}`
              : `Move to ${targetScope} failed while removing source skill '${skillId}'. Rolled back destination copy. Source path: ${doc.path}. Destination path: ${targetPath}. Error: ${error instanceof Error ? error.message : String(error)}`,
          };
        }

        return {
          success: true,
          message: `Skill '${doc.displayName || doc.name}' moved to ${targetScope}.`,
          fileName: path.basename(targetPath),
          skillId: targetSkillId,
          scope: targetScope,
          path: targetPath,
        };
      });
    } catch (error) {
      return { success: false, error: this.mutationLockFailure("move", skillId, error) };
    }
  }

  async delete(skillId: string): Promise<SkillResult> {
    const resolved = await this.resolveMutableLocation(skillId);
    if ("error" in resolved) return { success: false, error: resolved.error };
    const { location } = resolved;
    const pinnedContext = this.captureProjectContext();

    try {
      return await this.withSkillLock(location.path, async () => {
        if (this.projectContextChanged(pinnedContext)) return this.projectChangedResult("delete", skillId);
        const untrustedNow = this.repoRootMutationRefusal(location.path);
        if (untrustedNow) return { success: false, error: untrustedNow };
        const doc = await this.readLocation(location);
        if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };

        const untrusted = this.repoRootMutationRefusal(doc.path);
        if (untrusted) return { success: false, error: untrusted };

        await fs.unlink(doc.path);
        if (path.basename(doc.path) === "SKILL.md") {
          await this.removeEmptyParents(path.dirname(doc.path), this.rootContaining(doc.path) ?? this.getScopeRoot(doc.scope));
        }

        return {
          success: true,
          message: `Skill '${doc.displayName || doc.name}' deleted.`,
          fileName: doc.fileName,
          skillId: doc.skillId,
          scope: doc.scope,
          path: doc.path,
        };
      });
    } catch (error) {
      return { success: false, error: this.mutationLockFailure("delete", skillId, error) };
    }
  }

  private resolveScope(scope: SkillScope | undefined, name: string, description: string, body: string): SkillScope {
    if (scope) return scope;
    if (!this.projectSkillsDir || !this.projectName) return "global";

    const haystack = `${name}\n${description}\n${body}`.toLowerCase();
    const projectLower = this.projectName.toLowerCase();

    const strongSignals = [
      haystack.includes(projectLower),
      /\bthis repo\b|\bthis repository\b|\bthis project\b|\bour codebase\b|\bour app\b/.test(haystack),
      /\bpackage\.json\b|\bpnpm-lock\.yaml\b|\byarn\.lock\b|\btsconfig\.json\b|\bdocker-compose(\.ya?ml)?\b|\b\.env(\.[a-z0-9._-]+)?\b/.test(haystack),
      /(^|\s)(src|app|apps|packages|services|scripts|tests|docs|infra|migrations|db|api|web|frontend|backend)\/[a-z0-9._/-]+/m.test(haystack),
      /\b(npm|pnpm|yarn|bun)\s+(run|test|build|dev|lint|deploy)\b/.test(haystack),
    ].filter(Boolean).length;

    const weakerSignals = [
      /\bdeploy\b|\brelease\b|\bmigrate\b|\bmonorepo\b|\bworkspace\b|\bstaging\b|\bproduction\b/.test(haystack),
      /\bteam convention\b|\bcodebase convention\b|\brepo convention\b/.test(haystack),
    ].filter(Boolean).length;

    return strongSignals >= 2 || (strongSignals >= 1 && weakerSignals >= 1) ? "project" : "global";
  }

  private getScopeRoot(scope: SkillScope): string | null {
    return scope === "global" ? this.globalSkillsDir : this.projectSkillsDir;
  }

  private async findSimilarGlobalSkillIds(candidateSlug: string, candidateDescription: string): Promise<string[]> {
    const NAME_SIMILARITY_THRESHOLD = 0.7;
    const DESCRIPTION_SIMILARITY_THRESHOLD = 0.75;

    const scored = await this.scoreGlobalSimilarity(candidateSlug, candidateDescription);

    return scored
      .filter((entry) => entry.nameSimilarity > NAME_SIMILARITY_THRESHOLD
        && entry.descriptionSimilarity > DESCRIPTION_SIMILARITY_THRESHOLD)
      .map((entry) => entry.skillId);
  }

  private async findNameCollisionGlobalSkillIds(candidateSlug: string, candidateDescription: string): Promise<string[]> {
    const NAME_SIMILARITY_THRESHOLD = 0.7;
    const DESCRIPTION_SIMILARITY_THRESHOLD = 0.75;

    const scored = await this.scoreGlobalSimilarity(candidateSlug, candidateDescription);

    return scored
      .filter((entry) => entry.nameSimilarity > NAME_SIMILARITY_THRESHOLD
        && entry.descriptionSimilarity <= DESCRIPTION_SIMILARITY_THRESHOLD)
      .map((entry) => entry.skillId);
  }

  private async scoreGlobalSimilarity(
    candidateSlug: string,
    candidateDescription: string,
  ): Promise<Array<{ skillId: string; nameSimilarity: number; descriptionSimilarity: number }>> {
    const globals = await this.loadIndex("global");
    const candidateNameTokens = tokenizeForSimilarity(candidateSlug.replace(/-/g, " "));
    const candidateDescriptionTokens = tokenizeForSimilarity(candidateDescription);

    return globals
      .map((skill) => {
        const nameTokens = tokenizeForSimilarity((skill.displayName || skill.name).replace(/-/g, " "));
        const descriptionTokens = tokenizeForSimilarity(skill.description || "");
        const nameSimilarity = jaccardSimilarity(candidateNameTokens, nameTokens);
        const descriptionSimilarity = jaccardSimilarity(candidateDescriptionTokens, descriptionTokens);

        return {
          skillId: skill.skillId,
          nameSimilarity,
          descriptionSimilarity,
        };
      })
      .sort((a, b) => {
        const byName = b.nameSimilarity - a.nameSimilarity;
        if (Math.abs(byName) > 0.0001) return byName;
        return b.descriptionSimilarity - a.descriptionSimilarity;
      });
  }

  private async collectLocations(scope?: SkillScope): Promise<SkillLocation[]> {
    const locations: SkillLocation[] = [];
    const seen = new Set<string>();

    if (!scope || scope === "global") {
      const globalLocations = await this.scanScope(this.globalSkillsDir, "global", true, this.projectName ?? undefined);
      for (const location of globalLocations) {
        if (seen.has(location.skillId)) continue;
        seen.add(location.skillId);
        locations.push(location);
      }
    }

    if ((!scope || scope === "project") && this.projectName) {
      // An untrusted repo root is withheld from reads as well as writes: Pi
      // would not load its skills, so listing or viewing them through the
      // store would hand the model repository content the user never
      // approved. Same trust source as the write gate (`repoWriteRoot`).
      const writeRoot = this.repoRootUntrusted() ? null : this.projectSkillsDir;
      const roots = [writeRoot, ...this.projectReadDirs].filter((dir): dir is string => !!dir);
      const seenRoots = new Set<string>();
      for (const root of roots) {
        const resolvedRoot = path.resolve(root);
        if (seenRoots.has(resolvedRoot)) continue;
        seenRoots.add(resolvedRoot);
        const projectLocations = await this.scanScope(root, "project", false, this.projectName);
        for (const location of projectLocations) {
          if (seen.has(location.skillId)) continue;
          seen.add(location.skillId);
          locations.push(location);
        }
      }
    }

    return locations;
  }

  private async scanScope(
    root: string,
    scope: SkillScope,
    allowRootMarkdown: boolean,
    projectName?: string,
  ): Promise<SkillLocation[]> {
    if (!await exists(root)) return [];
    const results: SkillLocation[] = [];

    const walk = async (dir: string, isRoot: boolean): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const dirs = entries.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
      const files = entries.filter((entry) => entry.isFile()).sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of dirs) {
        if (entry.name.startsWith(".")) continue;
        const childDir = path.join(dir, entry.name);
        const skillFile = path.join(childDir, "SKILL.md");
        if (await exists(skillFile)) {
          results.push({
            skillId: buildSkillId(scope, entry.name, projectName),
            scope,
            slug: entry.name,
            fileName: "SKILL.md",
            path: skillFile,
            projectName,
          });
        }
        await walk(childDir, false);
      }

      if (!isRoot || !allowRootMarkdown) return;

      for (const entry of files) {
        if (!entry.name.endsWith(".md") || entry.name === "SKILL.md") continue;
        const slug = slugify(path.basename(entry.name, ".md"));
        if (!slug) continue;
        results.push({
          skillId: buildSkillId(scope, slug, projectName),
          scope,
          slug,
          fileName: entry.name,
          path: path.join(dir, entry.name),
          projectName,
        });
      }
    };

    await walk(root, true);
    return results;
  }

  private async findLocationById(skillId: string): Promise<SkillLocation | null> {
    const parsed = parseSkillId(skillId);
    if (!parsed) return null;

    const locations = await this.collectLocations(parsed.scope);
    return locations.find((location) => location.skillId === skillId) ?? null;
  }

  private async readLocation(location: SkillLocation): Promise<SkillDocument | null> {
    try {
      const raw = await fs.readFile(location.path, "utf-8");
      const { meta, body } = parseFrontmatter(raw);
      const skillName = meta.name?.trim() || location.slug;
      const displayName = meta.display_name?.trim() || undefined;
      return {
        skillId: location.skillId,
        scope: location.scope,
        fileName: location.fileName,
        path: location.path,
        projectName: location.projectName,
        name: skillName,
        displayName,
        description: meta.description?.trim() || "",
        version: Number.parseInt(meta.version || "1", 10) || 1,
        created: meta.created || today(),
        updated: meta.updated || today(),
        body,
      };
    } catch {
      return null;
    }
  }

  private toIndex(doc: SkillDocument): SkillIndex {
    return {
      skillId: doc.skillId,
      scope: doc.scope,
      fileName: doc.fileName,
      path: doc.path,
      projectName: doc.projectName,
      name: doc.name,
      displayName: doc.displayName,
      description: doc.description,
      created: doc.created,
      updated: doc.updated,
    };
  }

  /**
   * Run `operation` under a scoped lease in the extension storage lock database.
   * Lock targets are synthetic paths beneath the extension's global parent, so
   * lock database files never land in a managed skill root or repository.
   */
  private async withScopedSkillLock<T>(lockId: string, operation: () => Promise<T>): Promise<T> {
    const lockBase = path.resolve(this.lockBaseDir);
    await fs.mkdir(lockBase, { recursive: true });
    const lockTarget = path.join(lockBase, "skill-locks", `${lockId}.lock`);
    return withMarkdownMutationLock(lockTarget, operation);
  }

  private async withSkillLock<T>(skillPath: string, operation: () => Promise<T>): Promise<T> {
    return this.withSkillLocks([skillPath], operation);
  }

  /**
   * Acquire one scoped lease per unique canonical skill path in sorted lock-id
   * order, then run `operation`. Sorting prevents opposite-endpoint moves from
   * deadlocking; nested scopes release outer leases if a later acquire or the
   * operation fails.
   */
  private async withSkillLocks<T>(skillPaths: string[], operation: () => Promise<T>): Promise<T> {
    const ids = [...new Set(await Promise.all(skillPaths.map(async (skillPath) => {
      const canonical = await canonicalStoragePath(path.resolve(skillPath));
      return createHash("sha256").update(canonical).digest("hex");
    })))].sort();

    let run: () => Promise<T> = operation;
    for (let index = ids.length - 1; index >= 0; index--) {
      const lockId = ids[index];
      const inner = run;
      run = () => this.withScopedSkillLock(lockId, inner);
    }
    return run();
  }

  private mutationLockFailure(action: string, skillId: string, error: unknown): string {
    const message = errorMessage(error);
    if (/already in progress/i.test(message)) {
      return `Another skill mutation is already in progress for '${skillId}'. Try again.`;
    }
    return `Could not ${action} skill '${skillId}': ${message}`;
  }

  private async resolveMutableLocation(skillId: string): Promise<{ location: SkillLocation } | { error: string }> {
    const location = await this.findLocationById(skillId);
    if (!location) {
      const hidden = await this.hiddenRepoSkillRefusal(skillId);
      return { error: hidden ?? `Skill '${skillId}' not found.` };
    }
    const untrusted = this.repoRootMutationRefusal(location.path);
    if (untrusted) return { error: untrusted };
    return { location };
  }

  private duplicateSkillResult(slug: string, skillId: string): SkillResult {
    return {
      success: false,
      error: `Skill '${slug}' already exists (${skillId}). Use 'patch' or 'update' to update it.`,
      conflictType: "duplicate",
      similarSkillIds: [skillId],
      suggestedAction: "patch",
    };
  }

  private captureProjectContext(): ProjectContextSnapshot {
    return {
      projectName: this.projectName,
      projectSkillsDir: this.projectSkillsDir,
      projectReadDirs: this.projectReadDirs,
      repoWriteBoundary: this.repoWriteBoundary,
    };
  }

  private projectContextChanged(pinned: ProjectContextSnapshot): boolean {
    return this.projectName !== pinned.projectName
      || this.projectSkillsDir !== pinned.projectSkillsDir
      || this.repoWriteBoundary !== pinned.repoWriteBoundary
      || this.projectReadDirs.length !== pinned.projectReadDirs.length
      || this.projectReadDirs.some((dir, index) => dir !== pinned.projectReadDirs[index]);
  }

  private projectChangedResult(action: string, skillId: string): SkillResult {
    return {
      success: false,
      error: `Cannot ${action} '${skillId}': the active project changed while waiting for the skill lock. Retry in the active project.`,
    };
  }

  /**
   * Prepare the `<root>/<slug>` directory for a write, refusing anything that
   * would leave the write boundary.
   *
   * An existing entry at the destination is how a repo-local write escapes its
   * root: `<root>/<slug>` can be a symlink to a directory elsewhere, and a
   * plain `mkdir -p` + write would land SKILL.md outside the repository. Any
   * existing entry therefore blocks the write (lstat, so a symlink is seen as a
   * link instead of as its target). The boundary itself is resolved through
   * realpath, so a symlinked root (`.agents/skills -> ../outside`) is refused
   * against the worktree top rather than accepted against its own target.
   *
   * Containment is checked BEFORE anything is created: `mkdir -p` follows a
   * symlinked ancestor, so checking only after the mkdir would refuse the
   * write but leave an empty `skills/` folder at the link's target. The
   * nearest existing ancestor resolves symlinks even when the root itself
   * does not exist yet.
   */
  private async prepareWriteDirectory(root: string, slug: string): Promise<{ dir: string } | { error: string }> {
    const targetDir = path.join(root, slug);
    const existing = await lstatOrNull(targetDir);
    if (existing) {
      const kind = existing.isSymbolicLink()
        ? "a symbolic link"
        : existing.isDirectory() ? "a directory" : "a file";
      return { error: `${targetDir} already exists as ${kind}` };
    }

    // Both sides resolve through the nearest existing ancestor so a missing
    // root and a missing boundary compare on the same real base (on macOS
    // even os.tmpdir() sits behind /var -> /private/var).
    const boundaryReal = await realpathNearestExisting(this.writeBoundaryFor(root));
    const rootReal = await realpathNearestExisting(root);
    if (!isPathInside(rootReal, boundaryReal)) {
      return { error: `${root} resolves to ${rootReal}, outside ${boundaryReal}` };
    }

    await fs.mkdir(root, { recursive: true });
    // Backstop against a symlink swapped in between the check and the mkdir:
    // the root now exists, so this resolves the full path. Do not leave the
    // directory we just created behind (best effort; rmdir only removes it
    // when empty).
    const rootRealAfter = await fs.realpath(root);
    if (!isPathInside(rootRealAfter, boundaryReal)) {
      await fs.rmdir(root).catch(() => {});
      return { error: `${root} resolves to ${rootRealAfter}, outside ${boundaryReal}` };
    }

    try {
      await fs.mkdir(targetDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") return { error: `${targetDir} already exists` };
      throw error;
    }

    const dirReal = await fs.realpath(targetDir);
    if (!isPathInside(dirReal, rootReal)) {
      // Best effort: do not leave the directory we just created behind.
      await fs.rmdir(targetDir).catch(() => {});
      return { error: `${targetDir} resolves to ${dirReal}, outside ${boundaryReal}` };
    }

    return { dir: targetDir };
  }

  /** The containment boundary for writes into `root` (the worktree top in repo mode). */
  private writeBoundaryFor(root: string): string {
    if (this.repoWriteBoundary && this.projectSkillsDir
      && path.resolve(root) === path.resolve(this.projectSkillsDir)) {
      return this.repoWriteBoundary;
    }
    return root;
  }

  /**
   * Whether the repo write root is withheld because Pi has not trusted the
   * project. The single trust notion shared by the write gate and the read
   * gate in `collectLocations`.
   */
  private repoRootUntrusted(): boolean {
    return Boolean(this.repoWriteBoundary) && !this.repoWriteTrusted;
  }

  /**
   * Why a repo-mode write is refused, or null when it may proceed.
   *
   * Pi loads a project's `.agents/skills` only after the project is trusted.
   * Writing without trust would produce a skill the agent never sees (the same
   * silent write-loss the shadowing guard refuses elsewhere), so the write fails
   * with an actionable error instead of quietly landing in the home store.
   */
  private untrustedRepoRefusal(): string | null {
    if (!this.repoRootUntrusted()) return null;
    return `Refusing to write to ${this.projectSkillsDir}: Pi has not trusted this project, so a skill saved there would not load. `
      + `Trust the project (Pi asks on launch, /trust saves the answer) or set projectSkillsLocation to "home".`;
  }

  /** Refusal for mutating a file that already lives in the repo write root. */
  private repoRootMutationRefusal(filePath: string): string | null {
    return this.isInRepoWriteRoot(filePath) ? this.untrustedRepoRefusal() : null;
  }

  /**
   * A repo skill hidden from reads by the trust gate must still refuse
   * edits/deletes/moves with the actionable trust error instead of a bare
   * "not found". Existence-only probe at the repo root — no skill content is
   * read, so this cannot leak repository content to the model.
   */
  private async hiddenRepoSkillRefusal(skillId: string): Promise<string | null> {
    if (!this.repoRootUntrusted() || !this.projectSkillsDir) return null;
    const parsed = parseSkillId(skillId);
    if (!parsed || parsed.scope !== "project" || parsed.projectName !== (this.projectName ?? "")) return null;
    const candidate = path.join(this.projectSkillsDir, parsed.slug, "SKILL.md");
    return (await exists(candidate)) ? this.untrustedRepoRefusal() : null;
  }

  private isInRepoWriteRoot(filePath: string): boolean {
    if (!this.repoWriteBoundary || !this.projectSkillsDir) return false;
    const root = path.resolve(this.projectSkillsDir);
    return isPathInside(path.resolve(filePath), root);
  }

  /** Human label for a project root, as supplied by the caller. */
  private labelForRoot(root: string): string | null {
    return this.projectRootLabels[path.resolve(root)] ?? null;
  }

  /**
   * The discovered root that actually contains `filePath` — the write root,
   * a read root, or the global root. Used as the cleanup boundary so removing
   * a skill stored in a read root (e.g. the home store in repo mode) still
   * prunes its empty parent directories instead of skipping cleanup.
   */
  private rootContaining(filePath: string): string | null {
    const roots = [this.globalSkillsDir, this.projectSkillsDir, ...this.projectReadDirs];
    for (const root of roots) {
      if (root && filePath.startsWith(root + path.sep)) return root;
    }
    return null;
  }

  private async removeEmptyParents(startDir: string, stopDir: string | null): Promise<void> {
    if (!stopDir) return;

    let current = startDir;
    while (current.startsWith(stopDir) && current !== stopDir) {
      try {
        const entries = await fs.readdir(current);
        if (entries.length > 0) return;
        await fs.rmdir(current);
        current = path.dirname(current);
      } catch {
        return;
      }
    }
  }
}
