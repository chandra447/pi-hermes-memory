import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatFrontmatter, parseFrontmatter, rewriteFrontmatter } from "../../src/store/skill-utils.js";

describe("formatFrontmatter", () => {
  it("quotes string fields safely for YAML", () => {
    const raw = formatFrontmatter({
      name: "audit-agents-md",
      displayName: "Audit AGENTS.md",
      description: "Audit and restructure AGENTS.md files: remove cross-references between sections",
      version: 1,
      created: "2026-05-18",
      updated: "2026-05-18",
      body: "# Steps\n1. Do thing",
    });

    assert.ok(raw.includes('name: "audit-agents-md"'));
    assert.ok(raw.includes('description: "Audit and restructure AGENTS.md files: remove cross-references between sections"'));
    assert.ok(raw.includes('display_name: "Audit AGENTS.md"'));
  });
});

describe("parseFrontmatter", () => {
  it("reads a folded block scalar as its folded text, not as the '>-' marker", () => {
    const { meta } = parseFrontmatter([
      "---",
      "name: folder",
      "description: >-",
      "  Release the desktop app with the signed build",
      "  and the notarized DMG",
      "---",
      "## Procedure",
      "1. Ship",
    ].join("\n"));

    assert.strictEqual(meta.description, "Release the desktop app with the signed build and the notarized DMG");
  });

  it("keeps a literal block scalar's line breaks", () => {
    const { meta } = parseFrontmatter(["---", "when: |", "  first line", "  second line", "---", "body"].join("\n"));

    assert.strictEqual(meta.when.trimEnd(), "first line\nsecond line");
  });
});

describe("rewriteFrontmatter", () => {
  const handWritten = [
    "---",
    "name: hand-written",
    "description: >-",
    "  Original folded description",
    "license: MIT",
    "allowed-tools: Bash, Read",
    "metadata:",
    "  owner: platform",
    "disable-model-invocation: true",
    "custom: keep me",
    "---",
    "## Procedure",
    "1. Old",
  ].join("\n");

  it("changes only the requested keys and keeps the rest byte-identical", () => {
    const result = rewriteFrontmatter(handWritten, { version: 2, updated: "2026-06-01" });
    assert.ok("raw" in result, "expected a rewrite");

    assert.ok(result.raw.includes("license: MIT"));
    assert.ok(result.raw.includes("allowed-tools: Bash, Read"));
    assert.ok(result.raw.includes("metadata:\n  owner: platform"));
    assert.ok(result.raw.includes("disable-model-invocation: true"));
    assert.ok(result.raw.includes("custom: keep me"));
    assert.ok(result.raw.includes("description: >-\n  Original folded description"));
    assert.ok(result.raw.includes("version: 2"));
    assert.ok(result.raw.includes('updated: "2026-06-01"'));
    assert.ok(result.raw.endsWith("## Procedure\n1. Old"));
  });

  it("replaces a folded description with the given text and leaves no '>-' literal", () => {
    const result = rewriteFrontmatter(handWritten, { description: "New description" });
    assert.ok("raw" in result);

    assert.ok(result.raw.includes('description: "New description"'));
    assert.ok(!result.raw.includes(">-"));
    assert.ok(result.raw.includes("license: MIT"));
  });

  it("appends a missing key and can remove one", () => {
    const appended = rewriteFrontmatter(handWritten, { created: "2026-06-01" });
    assert.ok("raw" in appended);
    assert.ok(appended.raw.includes('created: "2026-06-01"'));

    const removed = rewriteFrontmatter(handWritten, { license: undefined });
    assert.ok("raw" in removed);
    assert.ok(!removed.raw.includes("license:"));
  });

  it("replaces the body while keeping the frontmatter", () => {
    const result = rewriteFrontmatter(handWritten, { version: 2 }, "## Procedure\n1. New");
    assert.ok("raw" in result);

    assert.ok(result.raw.endsWith("---\n## Procedure\n1. New"));
    assert.ok(result.raw.includes("custom: keep me"));
  });

  it("refuses files without frontmatter or with an unclosed block", () => {
    const missing = rewriteFrontmatter("## Procedure\n1. No frontmatter", { version: 2 });
    assert.ok("error" in missing);
    assert.match(missing.error, /no YAML frontmatter/);

    const unclosed = rewriteFrontmatter("---\nname: broken\n## Procedure", { version: 2 });
    assert.ok("error" in unclosed);
    assert.match(unclosed.error, /never closes/);
  });
});
