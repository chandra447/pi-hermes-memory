import assert from "node:assert/strict";
import { it } from "node:test";
import { measureStorageTool } from "../src/lifecycle-timing.ts";

it("times the whole operation and reports only allowlisted names and outcomes", async () => {
  const lines: string[] = [];
  let time = 0;
  const options = { enabled: true, now: () => time, log: (line: string) => lines.push(line) };
  const error = new Error("private content");
  for (const success of [true, false]) {
    const result = { details: { success, query: "private" } };
    assert.equal(await measureStorageTool("memory_search", async () => {
      await Promise.resolve();
      time += 12;
      return result;
    }, options), result);
  }
  const fail = async (): Promise<never> => { throw error; };
  await assert.rejects(measureStorageTool("memory_add", fail, options), e => e === error);
  const silent = { ...options, now: (): never => assert.fail("unexpected clock read") };
  await assert.rejects(measureStorageTool("private", fail, silent), e => e === error);
  await assert.rejects(measureStorageTool("memory_add", fail, { ...silent, enabled: false }), e => e === error);
  assert.deepEqual(lines, [
    "[pi-hermes-memory timing] storage.memory_search.success: 12ms",
    "[pi-hermes-memory timing] storage.memory_search.failure: 12ms",
    "[pi-hermes-memory timing] storage.memory_add.failure: 0ms",
  ]);
  const broken = { ...options, log: () => { throw new Error("closed"); } };
  await assert.rejects(measureStorageTool("memory_remove", fail, broken), e => e === error);
  const result = { details: { success: true } };
  assert.equal(await measureStorageTool("session_search", async () => result, broken), result);
});
