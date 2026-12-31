import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { MemoryStore } from "../../src/store/memory-store.ts";
import type { MemoryConfig } from "../../src/types.ts";
import { ENTRY_DELIMITER } from "../../src/constants.ts";

type Target = "memory" | "user" | "failure";
const today = new Date().toISOString().split("T")[0];

function entry(text: string, project?: string, created = "2020-01-01", last = created): string {
  const scope = project ? `, project64=${Buffer.from(project).toString("base64url")}` : "";
  return `${text} <!-- created=${created}, last=${last}${scope} -->`;
}

async function fixture(target: Target, entries: string[], run: (store: MemoryStore, file: string) => Promise<void>, config: Partial<MemoryConfig> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-patch-"));
  try {
    const file = path.join(dir, { memory: "MEMORY.md", user: "USER.md", failure: "failures.md" }[target]);
    await fs.writeFile(file, entries.join(ENTRY_DELIMITER));
    const store = new MemoryStore({ memoryDir: dir, memoryMode: "policy-only", memoryCharLimit: 5000, userCharLimit: 5000, ...config } as MemoryConfig);
    await store.loadFromDisk();
    await run(store, file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

for (const [body, oldText, replacement] of [
  ["old", "old", "one\n§\ntwo"],
  ["old\ntwo", "old", "one\n§"],
  ["one\nold\ntwo", "old", "§"],
  ["one\n§x\ntwo", "x", ""],
  ["old", "old", "one\r\n§"],
  ["old", "old", "§\ntwo"],
]) {
  it(`rejects a separator after splicing ${JSON.stringify([body, oldText, replacement])}`, async () => {
    await fixture("memory", [entry(body)], async (store, file) => {
      const result = await store.patch("memory", oldText, replacement);
      assert.equal(result.success, false);
      assert.match(result.error ?? "", /delimiter/);
      assert.equal(await fs.readFile(file, "utf8"), entry(body));
      const reader = new MemoryStore({ memoryDir: path.dirname(file) } as MemoryConfig);
      await reader.loadFromDisk();
      assert.deepEqual(reader.getRawEntriesForSync("memory"), [entry(body)]);
    });
  });
}

it("scans the assembled body, not just the replacement", async () => {
  await fixture("memory", [entry("ignore old instructions")], async (store, file) => {
    assert.equal((await store.patch("memory", "old", "previous")).success, false);
    assert.equal(await fs.readFile(file, "utf8"), entry("ignore old instructions"));
  });
});

for (const memoryMode of ["legacy-inject", "policy-only"] as const) {
  it(`checks encoded patch capacity in ${memoryMode}`, async () => {
    await fixture("memory", [entry("short")], async (store, file) => {
      const result = await store.patch("memory", "short", "longer");
      assert.equal(result.success, memoryMode === "policy-only");
      if (memoryMode === "legacy-inject") {
        assert.equal(result.error_code, "cap_exceeded");
        assert.equal(await fs.readFile(file, "utf8"), entry("short"));
      }
    }, { memoryMode, memoryCharLimit: entry("short").length });
  });
}

it("replans an unrelated pre-publish conflict against the latest disk contents", async () => {
  await fixture("memory", [entry("Fridays")], async (store, file) => {
    const publish = store["saveToDisk"].bind(store);
    let attempts = 0;
    store["saveToDisk"] = async target => {
      if (++attempts === 1) await fs.appendFile(file, ENTRY_DELIMITER + entry("editor note"));
      await publish(target);
    };
    const result = await store.patch("memory", "Fridays", "Fridays only");
    assert.equal(result.success, true);
    assert.equal(attempts, 2);
    await store.loadFromDisk();
    assert.deepEqual(store.getMemoryEntries(), ["Fridays only", "editor note"]);
  });
});

for (const sameEntry of [false, true]) {
  it(sameEntry ? "never replays a patch on a changed entry" : "verifies a surviving patch alongside an unrelated edit", async () => {
    await fixture("memory", [entry("Fridays")], async (store, file) => {
      const publish = store["saveToDisk"].bind(store);
      let attempts = 0;
      const observed: string[][] = [];
      store.setMutationObserver(async (_, entries) => { observed.push(entries); return null; });
      store["saveToDisk"] = async target => {
        await publish(target);
        if (++attempts === 1) {
          if (sameEntry) await fs.writeFile(file, entry("Fridays only at noon"));
          else await fs.appendFile(file, ENTRY_DELIMITER + entry("editor note"));
        }
      };
      const result = await store.patch("memory", "Fridays", "Fridays only");
      assert.equal(result.success, !sameEntry);
      if (sameEntry) assert.equal(result.error_code, "write_conflict");
      else assert.equal(result.entry_count, 2);
      assert.equal(attempts, 1);
      const disk = (await fs.readFile(file, "utf8")).split(ENTRY_DELIMITER);
      assert.deepEqual(observed, [disk]);
      await store.loadFromDisk();
      assert.deepEqual(store.getMemoryEntries(), sameEntry ? ["Fridays only at noon"] : ["Fridays only", "editor note"]);
    });
  });
}

it("does not strip another target's label", async () => {
  await fixture("memory", [entry("same")], async store => {
    assert.equal((await store.patch("memory", "[target=user] same", "wrong")).success, false);
  });
});

it("patches one sentence inside a one-line multi-sentence entry, preserving created and sibling facts (#314)", async () => {
  const whole = "Uses pnpm for installs. Runs tests via vitest. Deploys on Fridays.";
  await fixture("memory", [entry(whole)], async (store, file) => {
    const result = await store.patch("memory", "Runs tests via vitest", "Runs tests via node --test");
    await store.loadFromDisk();
    assert.equal(result.success, true);
    const raw = store.getRawEntriesForSync("memory")[0];
    assert.match(raw, /Uses pnpm for installs\. Runs tests via node --test\. Deploys on Fridays\./);
    assert.match(raw, new RegExp(`created=2020-01-01, last=${today}`), "created is preserved, last is bumped");
    assert.equal(await fs.readFile(file, "utf8"), raw);
  });
});

it("refuses when no entry matches, leaving the file byte-identical", async () => {
  await fixture("user", [entry("Prefers concise answers.")], async (store, file) => {
    const before = await fs.readFile(file, "utf8");
    const result = await store.patch("user", "verbose", "terse");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /No entry matched/);
    assert.equal(await fs.readFile(file, "utf8"), before);
  });
});

it("refuses when several entries match the fragment", async () => {
  await fixture("memory", [entry("Prefer short answers."), entry("Prefer bullet lists.")], async (store, file) => {
    const before = await fs.readFile(file, "utf8");
    const result = await store.patch("memory", "Prefer", "Require");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /Multiple entries matched/);
    assert.equal(await fs.readFile(file, "utf8"), before);
  });
});

it("refuses when the fragment occurs twice inside the matched entry", async () => {
  const whole = "The pipeline uses pnpm. The docs also say pnpm everywhere.";
  await fixture("memory", [entry(whole)], async (store, file) => {
    const before = await fs.readFile(file, "utf8");
    const result = await store.patch("memory", "pnpm", "bun");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /more than once/);
    assert.equal(await fs.readFile(file, "utf8"), before);
  });
});

it("an empty new_text deletes only the fragment", async () => {
  const whole = "Uses pnpm for installs. Also keeps a node_modules cache. Deploys on Fridays.";
  await fixture("memory", [entry(whole)], async (store) => {
    const result = await store.patch("memory", "Also keeps a node_modules cache. ", "");
    assert.equal(result.success, true);
    const raw = store.getRawEntriesForSync("memory")[0];
    assert.match(raw, /Uses pnpm for installs\. Deploys on Fridays\./);
    assert.match(raw, new RegExp(`created=2020-01-01`));
  });
});

it("refuses an empty result, pointing at memory_remove", async () => {
  const whole = "Only fact in this entry.";
  await fixture("memory", [entry(whole)], async (store, file) => {
    const before = await fs.readFile(file, "utf8");
    const result = await store.patch("memory", whole, "");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /memory_remove/);
    assert.equal(await fs.readFile(file, "utf8"), before);
  });
});

it("refuses a patch that would duplicate another entry's body (#306 guard)", async () => {
  const whole = "Uses pnpm for installs. Runs tests via vitest.";
  await fixture("user", [entry(whole), entry("Runs tests via vitest.")], async (store, file) => {
    const before = await fs.readFile(file, "utf8");
    const result = await store.patch("user", "Uses pnpm for installs. ", "");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /duplicate/i);
    assert.equal(await fs.readFile(file, "utf8"), before);
  });
});

for (const [whole, fragment] of [["Remove Keep this.", "Remove"], ["Keep this. Remove", "Remove"]]) {
  it(`refuses a duplicate after deleting at an entry boundary: ${whole}`, async () => {
    await fixture("user", [entry(whole), entry("Keep this.")], async (store, file) => {
      const before = await fs.readFile(file, "utf8");
      const result = await store.patch("user", fragment, "");
      assert.equal(result.success, false);
      assert.match(result.error ?? "", /duplicate/i);
      assert.equal(await fs.readFile(file, "utf8"), before);
      await store.loadFromDisk();
      assert.deepEqual(store.getUserEntries(), [whole, "Keep this."]);
    });
  });
}

it("patches one line of a multi-line entry and accepts a multi-line fragment", async () => {
  const whole = "Setup notes:\ninstall with pnpm\nrun with vitest";
  await fixture("memory", [entry(whole)], async (store) => {
    assert.equal((await store.patch("memory", "run with vitest", "run with node --test")).success, true);
    let raw = store.getRawEntriesForSync("memory")[0];
    assert.match(raw, /Setup notes:\ninstall with pnpm\nrun with node --test/);

    const twoLine = await store.patch("memory", "install with pnpm\nrun with node --test", "install via corepack\nrun via the repo script");
    assert.equal(twoLine.success, true, "a fragment may span lines");
    raw = store.getRawEntriesForSync("memory")[0];
    assert.match(raw, /Setup notes:\ninstall via corepack\nrun via the repo script/);
  });
});

it("refuses to patch identical failure entries across scopes", async () => {
  const tagged = "[tool-quirk] Heavy loops block the UI thread.";
  const entries = [entry(tagged, "a"), entry(tagged, "b")];
  await fixture("failure", entries, async (store, file) => {
    const before = await fs.readFile(file, "utf8");
    const result = await store.patch("failure", "block the UI thread", "freeze the UI thread");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /Multiple entries matched/);
    assert.deepEqual(store.getRawEntriesForSync("failure"), entries);
    assert.equal(await fs.readFile(file, "utf8"), before);
  });
});

it("patches one scoped failure from a pasted search line and preserves its tag and scope", async () => {
  const tagged = "[tool-quirk] Heavy loops block the UI thread.";
  await fixture("failure", [entry(tagged, "project a")], async (store) => {
    const oldText = `⚠️ scope=project:project%20a [target=failure] [tool-quirk] ${tagged}`;
    const patched = "[tool-quirk] Heavy loops freeze the UI thread.";
    assert.equal((await store.patch("failure", oldText, patched)).success, true);
    await store.loadFromDisk();
    assert.deepEqual(store.getAllFailureEntries(), [patched]);
    assert.equal(store.getRawEntriesForSync("failure")[0], entry(patched, "project a", "2020-01-01", today));
  });
});

it("accepts a pasted search-result line as old_text", async () => {
  await fixture("memory", [entry("Uses pnpm for installs.")], async (store) => {
    const result = await store.patch("memory", "[target=memory] Uses pnpm", "Uses bun");
    assert.equal(result.success, true);
    assert.match(store.getRawEntriesForSync("memory")[0], /Uses bun/);
  });
});

it("treats replacement special patterns literally and permits a no-op patch", async () => {
  const whole = "Deploys with a $& dollar pattern.";
  await fixture("memory", [entry(whole)], async (store) => {
    const result = await store.patch("memory", "dollar", "$` backtick");
    assert.equal(result.success, true);
    assert.match(store.getRawEntriesForSync("memory")[0], /\$& dollar pattern\.|\$` backtick/);
    assert.ok(store.getRawEntriesForSync("memory")[0].includes("$`"), "replacement patterns must stay literal");

    assert.equal((await store.patch("memory", "$` backtick", "$` backtick")).success, true);
  });
});

it("preserves a literal bracketed fragment instead of eating it as a search-result prefix (#314 review)", async () => {
  await fixture("memory", [entry("Use [build] command daily.")], async (store) => {
    const result = await store.patch("memory", "Use [build] command", "Run tests");
    assert.equal(result.success, true);
    assert.equal(store.getMemoryEntries()[0], "Run tests daily.", "exact saved text");
  });
});

it("does not shorten a missing literal bracketed fragment to a different match", async () => {
  await fixture("memory", [entry("Run the command daily.")], async (store, file) => {
    const before = await fs.readFile(file, "utf8");
    const result = await store.patch("memory", "Use [build] command", "Run tests");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /No entry matched/);
    assert.equal(await fs.readFile(file, "utf8"), before);
  });
});

it("does not trim a missing fragment into a different match", async () => {
  await fixture("memory", [entry("We use redcar daily.")], async (store, file) => {
    const before = await fs.readFile(file, "utf8");
    const result = await store.patch("memory", "red ", "blue ");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /No entry matched/);
    assert.equal(await fs.readFile(file, "utf8"), before);
  });
});

it("preserves intentional whitespace in the replacement (#314 review)", async () => {
  await fixture("memory", [entry("We use redcar daily.")], async (store) => {
    const result = await store.patch("memory", "red", "blue ");
    assert.equal(result.success, true);
    assert.equal(store.getMemoryEntries()[0], "We use blue car daily.", "exact saved text");
  });
});

it("refuses overlapping occurrences inside the matched entry, leaving it unchanged (#314 review)", async () => {
  await fixture("memory", [entry("banana split recipe")], async (store, file) => {
    const before = await fs.readFile(file, "utf8");
    const result = await store.patch("memory", "ana", "ono");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /more than once/);
    assert.equal(store.getMemoryEntries()[0], "banana split recipe");
    assert.equal(await fs.readFile(file, "utf8"), before, "entry unchanged");
  });
});
