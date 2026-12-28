import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { rmTestDir } from "./helpers/cleanup.js";

it("a full store on a compiled host consolidates with the session model and starts no child", async () => {
  const agentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-compiled-host-"));
  const previousAgentRoot = process.env.PI_CODING_AGENT_DIR;
  const previousEntry = process.argv[1];
  const handlers: Record<string, Array<(event: any, ctx: any) => unknown>> = {};
  const tools: Record<string, { execute: (...args: any[]) => Promise<any> }> = {};
  const execCalls: unknown[] = [];
  const ctx = {
    cwd: agentRoot,
    model: undefined,
    modelRegistry: { getAvailable: () => [], getAll: () => [] },
    sessionManager: { getBranch: () => [], getSessionFile: () => undefined },
    ui: { notify() {}, setStatus() {} },
  };
  try {
    await fs.writeFile(path.join(agentRoot, "hermes-memory-config.json"), JSON.stringify({
      memoryMode: "legacy-inject",
      memoryCharLimit: 200,
      overflowGraceMs: 0,
      reviewEnabled: false,
      flushOnCompact: false,
      flushOnShutdown: false,
      correctionDetection: false,
    }));
    process.env.PI_CODING_AGENT_DIR = agentRoot;
    process.argv[1] = "/$bunfs/root/omp-darwin-arm64";
    const { default: registerExtension } = await import("../src/index.js");
    registerExtension({
      on: (event: string, handler: any) => { (handlers[event] ??= []).push(handler); },
      registerTool: (tool: any) => { tools[tool.name] = tool; },
      registerCommand() {},
      exec: async (...args: unknown[]) => { execCalls.push(args); return { code: 1, stdout: "", stderr: "" }; },
    } as any);
    for (const handler of handlers.session_start ?? []) await handler({}, ctx);

    const add = (content: string) =>
      tools.memory_add.execute("id", { target: "memory", content }, undefined, undefined, ctx);
    assert.equal((await add("a".repeat(120))).details.success, true);
    const refused = await add("b".repeat(120));

    assert.equal(refused.details.success, false);
    // The session has no model, which only the in-process path reports.
    assert.match(JSON.stringify(refused.details), /In-process consolidation freed no space: no_model/);
    assert.equal(execCalls.length, 0);
  } finally {
    process.argv[1] = previousEntry;
    for (const handler of handlers.session_shutdown ?? []) await handler({ reason: "quit" }, ctx);
    if (previousAgentRoot === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentRoot;
    await rmTestDir(agentRoot);
  }
});
