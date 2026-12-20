import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  Input,
  Key,
  decodeKittyPrintable,
  fuzzyFilter,
  matchesKey,
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "../src/tui-compat.js";

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

describe("tui-compat text helpers", () => {
  it("measures ASCII, wide, combining, ANSI, and tab text", () => {
    assert.equal(visibleWidth(""), 0);
    assert.equal(visibleWidth("plain ASCII"), 11);
    assert.equal(visibleWidth("世界"), 4);
    assert.equal(visibleWidth("😀"), 2);
    assert.equal(visibleWidth("e\u0301"), 1);
    assert.equal(visibleWidth("a\tb"), 5);
    assert.equal(visibleWidth("\x1b[31mred\x1b[0m"), 3);
    assert.equal(visibleWidth("\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\"), 4);
    assert.equal(visibleWidth("\x1b_pi:c\x07x"), 1);
  });

  it("truncates ANSI and wide text without splitting graphemes", () => {
    const truncated = truncateToWidth("\x1b[31m世界世界\x1b[0m", 5, "…");
    assert.equal(visibleWidth(truncated), 5);
    assert.equal(stripAnsi(truncated), "世界…");
    assert.equal(stripAnsi(truncateToWidth("abcdef", 4)), "a...");
    assert.equal(truncateToWidth("abc", 5), "abc");
    assert.equal(truncateToWidth("abc", 0), "");
    assert.equal(stripAnsi(truncateToWidth("a世界", 4)), "a...");
  });

  it("slices visible columns across ANSI and wide text", () => {
    assert.equal(sliceByColumn("abcde", 1, 3), "bcd");
    assert.equal(sliceByColumn("世界世界", 0, 3, true), "世");
    assert.equal(sliceByColumn("世界世界", 0, 3, false), "世界");
    assert.equal(stripAnsi(sliceByColumn("\x1b[31mab\x1b[0m", 0, 1)), "a");
  });

  it("wraps wide and styled text while keeping ANSI style continuity", () => {
    assert.deepEqual(wrapTextWithAnsi("", 10), [""]);
    assert.deepEqual(wrapTextWithAnsi("世界世界", 3).map(stripAnsi), ["世", "界", "世", "界"]);
    const styled = wrapTextWithAnsi("\x1b[31mabcdef\x1b[0m", 4);
    assert.deepEqual(styled.map(stripAnsi), ["abcd", "ef"]);
    assert.ok(styled.every((line) => visibleWidth(line) <= 4));
    assert.ok(styled[1].includes("\x1b[31m"));
    assert.deepEqual(wrapTextWithAnsi("a\nb", 10), ["a", "b"]);
  });

  it("filters with fuzzy tokens", () => {
    assert.deepEqual(fuzzyFilter(["Alpha", "Beta"], "  ", (value) => value), ["Alpha", "Beta"]);
    assert.deepEqual(fuzzyFilter(["Beta", "Alpha"], "alp", (value) => value), ["Alpha"]);
  });
});

describe("tui-compat key helpers", () => {
  it("matches legacy, modified, and Kitty CSI-u keys", () => {
    assert.equal(matchesKey("\x1b", Key.escape), true);
    assert.equal(matchesKey("\x1b[27u", Key.escape), true);
    assert.equal(matchesKey("\x1b[27;1u", Key.escape), true);
    assert.equal(matchesKey("\x1b[27;1;27~", Key.escape), true);
    assert.equal(matchesKey("\x1b[27;2u", Key.escape), false);

    assert.equal(matchesKey("\r", Key.enter), true);
    assert.equal(matchesKey("\n", Key.enter), true);
    assert.equal(matchesKey("\x1b[13u", Key.enter), true);
    assert.equal(matchesKey("\x1b[57414u", Key.enter), true);
    assert.equal(matchesKey("\x1b[13;1u", Key.enter), true);
    assert.equal(matchesKey("\x1b[13;2u", Key.enter), false);

    assert.equal(matchesKey(" ", Key.space), true);
    assert.equal(matchesKey("\x1b[32u", Key.space), true);
    assert.equal(matchesKey("\x1b[32;1u", Key.space), true);
    assert.equal(matchesKey("\x1b[32;5u", Key.space), false);

    assert.equal(matchesKey("/", Key.slash), true);
    assert.equal(matchesKey("\x1b[47u", Key.slash), true);
    assert.equal(matchesKey("g", "g"), true);
    assert.equal(matchesKey("\x1b[103u", "g"), true);
    assert.equal(matchesKey("\x1b[103;2u", "g"), false);

    assert.equal(matchesKey("\t", Key.tab), true);
    assert.equal(matchesKey("\x1b[9u", Key.tab), true);

    assert.equal(matchesKey("\x1b[A", Key.up), true);
    assert.equal(matchesKey("\x1b[1;1A", Key.up), true);
    assert.equal(matchesKey("\x1b[1;2A", Key.up), false);
    assert.equal(matchesKey("\x1b[B", Key.down), true);
    assert.equal(matchesKey("\x1b[5~", Key.pageUp), true);
    assert.equal(matchesKey("\x1b[6~", Key.pageDown), true);
    assert.equal(matchesKey("\x1b[H", Key.home), true);
    assert.equal(matchesKey("\x1b[F", Key.end), true);
  });

  it("decodes Kitty printable characters and rejects non-printable sequences", () => {
    assert.equal(decodeKittyPrintable("\x1b[103u"), "g");
    assert.equal(decodeKittyPrintable("\x1b[47u"), "/");
    assert.equal(decodeKittyPrintable("\x1b[32u"), " ");
    assert.equal(decodeKittyPrintable("\x1b[128512u"), "😀");
    assert.equal(decodeKittyPrintable("\x1b[103:71;2u"), "G");
    assert.equal(decodeKittyPrintable("\x1b[27u"), undefined);
    assert.equal(decodeKittyPrintable("\x1b[103;5u"), undefined);
    assert.equal(decodeKittyPrintable("\x1b[103;3u"), undefined);
    assert.equal(decodeKittyPrintable("g"), undefined);
  });
});

describe("tui-compat Input", () => {
  it("edits by grapheme so backspace and cursor movement never split emoji", () => {
    const input = new Input();
    input.handleInput("a");
    input.handleInput("😀");
    assert.equal(input.getValue(), "a😀");
    assert.equal(input.cursor, 3);

    input.handleInput("\x1b[D");
    assert.equal(input.cursor, 1);
    input.handleInput("\x1b[C");
    assert.equal(input.cursor, 3);
    input.handleInput("\x7f");
    assert.equal(input.getValue(), "a");
    assert.equal(input.cursor, 1);
    assert.equal(input.getValue().isWellFormed(), true);

    const kitty = new Input();
    kitty.handleInput("a");
    kitty.handleInput("\x1b[128512u");
    kitty.handleInput("\x1b[127u");
    assert.equal(kitty.getValue(), "a");
    assert.equal(kitty.getValue().isWellFormed(), true);

    const forward = new Input();
    forward.setValue("a😀b");
    forward.cursor = 1;
    forward.handleInput("\x1b[3~");
    assert.equal(forward.getValue(), "ab");
    assert.equal(forward.cursor, 1);
  });

  it("accepts Kitty printable input, navigation keys, and rejects control characters", () => {
    const input = new Input();
    input.handleInput("\x1b[103u");
    input.handleInput("\x1b[47u");
    assert.equal(input.getValue(), "g/");
    input.handleInput("\x1b[H");
    assert.equal(input.cursor, 0);
    input.handleInput("\x1b[F");
    assert.equal(input.cursor, 2);
    input.handleInput("\x00");
    input.handleInput("\x1b[27u");
    assert.equal(input.getValue(), "g/");
  });
});

describe("package manifest", () => {
  it("declares no dependency on the removed terminal UI package", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as Record<string, Record<string, string> | undefined>;
    for (const section of ["dependencies", "devDependencies", "peerDependencies"]) {
      assert.equal(manifest[section]?.["@earendil-works/pi-tui"], undefined, section);
    }
  });
});
