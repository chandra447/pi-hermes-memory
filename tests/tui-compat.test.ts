import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  Input as UpstreamInput,
  decodeKittyPrintable as upstreamDecodeKittyPrintable,
  fuzzyFilter as upstreamFuzzyFilter,
  matchesKey as upstreamMatchesKey,
  setKittyProtocolActive as setUpstreamKittyProtocolActive,
  sliceByColumn as upstreamSliceByColumn,
  truncateToWidth as upstreamTruncateToWidth,
  visibleWidth as upstreamVisibleWidth,
  wrapTextWithAnsi as upstreamWrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  Input,
  Key,
  decodeKittyPrintable,
  fuzzyFilter,
  matchesKey,
  setKittyProtocolActive,
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "../src/tui-compat.js";
import { assertPiTuiAccepts } from "./helpers/pi-tui-render.js";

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
  it("declares no runtime or peer dependency on the terminal UI package", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as Record<string, Record<string, string> | undefined>;
    for (const section of ["dependencies", "peerDependencies"]) {
      assert.equal(manifest[section]?.["@earendil-works/pi-tui"], undefined, section);
    }
  });
});

describe("upstream pi-tui oracle", () => {
  it("real Pi TUI renderer rejects overflowing rows", () => {
    assert.throws(() => assertPiTuiAccepts({
      render: () => ["too wide"],
      invalidate: () => {},
    }, 5));
  });

  it("matches upstream width for emoji, wide symbols, ANSI, and Unicode sweeps", () => {
    const samples = [
      "✅", "❌", "⚡", "✨", "⭐", "⌚", "☕", "❗", "❓", "➕", "⏰", "⏳", "⛔",
      "✅ ⚡ ✨ ❌ ⭐", "世界", "👨‍👩‍👧‍👦", "🇺🇸", "1️⃣", "e\u0301",
      "\x1b[31m✅ 世界\x1b[0m",
      "\x1b]8;;https://example.com\x1b\\link✅\x1b]8;;\x1b\\",
      "a\t✅",
    ];
    for (const sample of samples) {
      assert.equal(visibleWidth(sample), upstreamVisibleWidth(sample), JSON.stringify(sample));
    }
    assert.equal(visibleWidth("✅ ⚡ ✨ ❌ ⭐"), 14);
    for (const [start, end, step] of [
      [0x20, 0x2fff, 1],
      [0x3000, 0x9fff, 1],
      [0xf900, 0xfaff, 1],
      [0xfe00, 0xfeff, 1],
      [0xff00, 0xffef, 1],
      [0x1f000, 0x1fbff, 1],
      [0x10000, 0x10ffff, 13],
    ] as const) {
      for (let codePoint = start; codePoint <= end; codePoint += step) {
        if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
        const text = String.fromCodePoint(codePoint);
        assert.equal(visibleWidth(text), upstreamVisibleWidth(text), `U+${codePoint.toString(16)}`);
      }
    }
  });

  it("matches upstream truncate, slice, and wrap for ANSI, wide, and linked text", () => {
    const atoms = [
      "a", "b", " ", "世", "界", "✅", "⚡", "😀", "\u0301", "\t", "\n",
      "\x1b[31m", "\x1b[0m", "\x1b[4m",
      "\x1b]8;;https://x.test\x1b\\", "\x1b]8;;\x1b\\",
      "\x1b]8;id=1;https://y.test\x07", "\x1b]8;;\x07",
    ];
    const strings = [
      "", "abc", "世界世界", "✅ ⚡ ✨", "a\tb",
      "\x1b[31mhello world\x1b[0m",
      "\x1b]8;;https://x.test\x1b\\hello world\x1b]8;;\x1b\\",
      "第一行 世界世界\x1b[0m继续",
      "处理中 世界世界世界世界 \x1b[1mvery long partial output\x1b[0m",
    ];
    let seed = 12345;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let index = 0; index < 80; index++) {
      let text = "";
      const length = 1 + Math.floor(random() * 8);
      for (let atom = 0; atom < length; atom++) {
        text += atoms[Math.floor(random() * atoms.length)] ?? "";
      }
      strings.push(text);
    }
    for (const text of strings) {
      for (const width of [1, 2, 3, 4, 5, 7, 10, 16]) {
        for (const ellipsis of ["...", "…", ""]) {
          for (const pad of [false, true]) {
            assert.equal(
              truncateToWidth(text, width, ellipsis, pad),
              upstreamTruncateToWidth(text, width, ellipsis, pad),
              JSON.stringify({ text, width, ellipsis, pad }),
            );
          }
        }
        assert.deepEqual(
          wrapTextWithAnsi(text, width),
          upstreamWrapTextWithAnsi(text, width),
          JSON.stringify({ text, width }),
        );
        for (const start of [0, 1, 3]) {
          for (const length of [0, 1, 2, 5, 10]) {
            for (const strict of [false, true]) {
              assert.equal(
                sliceByColumn(text, start, length, strict),
                upstreamSliceByColumn(text, start, length, strict),
                JSON.stringify({ text, start, length, strict }),
              );
            }
          }
        }
      }
    }
    const linked = "\x1b]8;;https://example.com\x1b\\abcdef\x1b]8;;\x1b\\";
    const wrapped = wrapTextWithAnsi(linked, 3);
    assert.deepEqual(wrapped, upstreamWrapTextWithAnsi(linked, 3));
    assert.ok(wrapped.slice(1).every((line) => line.includes("\x1b]8;;https://example.com")));
  });

  it("matches upstream fuzzy filtering and Kitty decoding", () => {
    const items = ["Debug TypeScript Errors", "Deploy Checklist", "Zebra 2 Runbook", "alpha1 beta", "1alpha"];
    for (const query of ["", " ", "dbg ts err", "deploy", "z2", "a1", "1a", "zzz"]) {
      assert.deepEqual(
        fuzzyFilter(items, query, (value) => value),
        upstreamFuzzyFilter(items, query, (value) => value),
        query,
      );
    }
    const sequences = new Set<string>(["g", "\x1b[27u"]);
    for (const codepoint of [9, 13, 27, 32, 47, 65, 71, 97, 103, 120, 127, 128512]) {
      for (let modifier = 1; modifier <= 10; modifier++) {
        sequences.add(`\x1b[${codepoint};${modifier}u`);
        sequences.add(`\x1b[${codepoint}:71;${modifier}u`);
        sequences.add(`\x1b[${codepoint};${modifier}:3u`);
        sequences.add(`\x1b[${codepoint}::97;${modifier}u`);
      }
    }
    for (const sequence of sequences) {
      assert.equal(
        decodeKittyPrintable(sequence),
        upstreamDecodeKittyPrintable(sequence),
        JSON.stringify(sequence),
      );
    }
  });

  it("matches upstream key matching in legacy and Kitty modes", () => {
    const keyIds = [
      "escape", "esc", "enter", "return", "tab", "shift+tab", "space",
      "ctrl+space", "alt+space", "backspace", "alt+backspace", "ctrl+backspace",
      "delete", "ctrl+d", "insert", "home", "end", "pageUp", "pageDown",
      "up", "down", "left", "right", "ctrl+left", "ctrl+right", "alt+left",
      "alt+right", "alt+b", "alt+f", "ctrl+b", "ctrl+f", "ctrl+a", "ctrl+e",
      "ctrl+w", "ctrl+u", "ctrl+k", "ctrl+y", "alt+y", "alt+d", "alt+delete",
      "ctrl+-", "ctrl+c", "/", "g", "x", "1", "ctrl+g", "shift+g", "alt+g",
      "ctrl+alt+g",
    ];
    const sequences = [
      "\x1b", "\r", "\n", "\x1b\r", "\t", " ", "\x1b ", "\x00", "\x7f", "\x08",
      "\x1b\x7f", "\x1b\b", "/", "g", "G", "x", "1",
      "\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x1bOA", "\x1bOB", "\x1bOH", "\x1bOF",
      "\x1b[1~", "\x1b[2~", "\x1b[3~", "\x1b[5~", "\x1b[6~", "\x1b[7~", "\x1b[8~",
      "\x1b[[5~", "\x1b[[6~", "\x1b[Z", "\x1bOM", "\x1b[1;1A", "\x1b[1;2A",
      "\x1b[1;3A", "\x1b[1;5A", "\x1b[1;3B", "\x1b[1;5B", "\x1b[1;3D",
      "\x1b[1;5D", "\x1b[1;3C", "\x1b[1;5C", "\x1bb", "\x1bf", "\x1bp", "\x1bn",
      "\x1bB", "\x1bF", "\x1b[2$", "\x1b[2^", "\x1b[3$", "\x1b[3^", "\x1bOa",
      "\x1bOb", "\x1bOc", "\x1bOd", "\x1b[a", "\x1b[b", "\x1b[c", "\x1b[d",
      "\x1b[5$", "\x1b[5^", "\x1b[6$", "\x1b[6^", "\x1b[7$", "\x1b[7^", "\x1b[8$",
      "\x1b[8^", "\x1b[27;1;27~", "\x1b[27;2;27~", "\x1f",
    ];
    for (let code = 1; code <= 26; code++) sequences.push(String.fromCharCode(code));
    for (const codepoint of [9, 13, 27, 32, 47, 65, 71, 97, 103, 120, 127, 57414]) {
      for (let modifier = 1; modifier <= 10; modifier++) {
        sequences.push(`\x1b[${codepoint};${modifier}u`);
        sequences.push(`\x1b[${codepoint}:71;${modifier}u`);
      }
    }
    try {
      for (const active of [false, true]) {
        setKittyProtocolActive(active);
        setUpstreamKittyProtocolActive(active);
        for (const keyId of keyIds) {
          for (const sequence of sequences) {
            assert.equal(
              matchesKey(sequence, keyId),
              upstreamMatchesKey(sequence, keyId),
              JSON.stringify({ active, keyId, sequence }),
            );
          }
        }
      }
    } finally {
      setKittyProtocolActive(false);
      setUpstreamKittyProtocolActive(false);
    }
  });

  it("matches upstream Input editing across random key sequences", () => {
    const inputs = [
      "a", "b", " ", "世", "😀", "✅", "\u0301", "\t", "\n", "\r",
      "\x7f", "\x1b[3~", "\x1b[D", "\x1b[C", "\x1b[H", "\x1b[F",
      "\x1bOD", "\x1bOC", "\x1b[1;5D", "\x1b[1;5C", "\x1b[1;3D", "\x1b[1;3C",
      "\x1bb", "\x1bf", "\x1bd", "\x1by", "\x1b\x7f",
      "\x01", "\x02", "\x03", "\x04", "\x05", "\x06", "\x0b", "\x15", "\x17",
      "\x19", "\x1f", "\x1b[103u", "\x1b[47u", "\x1b[127u", "\x00",
      "\x1b[200~paste\there\n\x1b[201~",
    ];
    let seed = 987654321;
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let trial = 0; trial < 120; trial++) {
      const local = new Input();
      const upstream = new UpstreamInput();
      const history: string[] = [];
      for (let step = 0; step < 25; step++) {
        const data = inputs[Math.floor(random() * inputs.length)] ?? "";
        history.push(data);
        local.handleInput(data);
        upstream.handleInput(data);
        const context = JSON.stringify({ trial, step, history });
        assert.equal(local.getValue(), upstream.getValue(), context);
        assert.equal(local.cursor, upstream.cursor, context);
        assert.deepEqual(local.render(20), upstream.render(20), context);
      }
    }
  });
});
