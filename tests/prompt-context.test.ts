import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDirectReviewUserPrompt, buildSubprocessReviewPrompt } from "../src/handlers/background-review.ts";
import { formatStoreExcerpt, formatStoreExcerptText, PROMPT_STORE_MAX_CHARS } from "../src/prompt-context.ts";

const DELIMITER = "\n§\n";

describe("formatStoreExcerpt", () => {
  it("returns a store at exactly the budget unchanged and bounds one character more", () => {
    const fits = ["a".repeat(2_000), "b".repeat(PROMPT_STORE_MAX_CHARS - 2_000 - DELIMITER.length)];
    assert.equal(formatStoreExcerpt(fits), fits.join(DELIMITER));

    const over = formatStoreExcerpt([fits[0], `${fits[1]}b`]);
    assert.ok(over.length <= PROMPT_STORE_MAX_CHARS);
    assert.equal(over, `[Partial list: 1 saved entry is not shown here.]${DELIMITER}${fits[1]}b`);
  });

  it("keeps the entries nearest the end in store order and counts the rest", () => {
    const entries = Array.from({ length: 30 }, (_, index) => `entry-${index} ${"x".repeat(700)}`);
    const [note, ...shown] = formatStoreExcerpt(entries).split(DELIMITER);

    assert.ok(shown.length > 1);
    assert.deepEqual(shown, entries.slice(-shown.length));
    assert.equal(note, `[Partial list: ${30 - shown.length} saved entries are not shown here.]`);
  });

  it("stays within the budget when many small entries fill it", () => {
    const entries = Array.from({ length: 5_000 }, (_, index) => `${index}`);
    assert.ok(formatStoreExcerpt(entries).length <= PROMPT_STORE_MAX_CHARS);
  });

  it("does not bound an already bounded excerpt a second time", () => {
    const excerpt = formatStoreExcerpt(Array.from({ length: 30 }, () => "x".repeat(700)));
    assert.equal(formatStoreExcerptText(excerpt), excerpt);
  });

  it("does not present a store of oversized entries as empty in review prompts", () => {
    const input = {
      parts: ["[USER]: hi"],
      currentMemory: "z".repeat(PROMPT_STORE_MAX_CHARS + 1),
      currentUser: "",
      currentProject: null,
    };
    for (const prompt of [buildDirectReviewUserPrompt(input), buildSubprocessReviewPrompt(input)]) {
      assert.match(prompt, /--- Current Memory ---\n\[Partial list: 1 saved entry is not shown here\.\]\n/);
      assert.match(prompt, /--- Current User Profile ---\n\(empty\)/);
    }
  });
});
