/**
 * /memory-maintenance — sanitized status, session-local controls, coalesced
 * display, headless fallback, replacement and remote visibility.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import {
  createMaintenanceStatus,
  MAINTENANCE_STATUS_SLOT,
  sanitizeMaintenanceProgress,
  type MaintenanceStatusOptions,
  type RemoteMaintenanceEntry,
} from "../../src/handlers/maintenance-status.js";
import type { MaintenanceProgress } from "../../src/maintenance.js";

type MaintenanceCommand = Omit<RegisteredCommand, "name" | "sourceInfo">;

interface HarnessOptions {
  pause?: () => void;
  resume?: () => void;
  readRemote?: MaintenanceStatusOptions["readRemote"];
  isActive?: MaintenanceStatusOptions["isActive"];
  coalesceMs?: number;
}

function createFakeTimers() {
  let nextId = 1;
  const pending = new Map<number, () => void>();
  return {
    setTimeoutFn: (callback: () => void, _ms: number) => {
      const id = nextId++;
      pending.set(id, callback);
      return id;
    },
    clearTimeoutFn: (handle: unknown) => {
      pending.delete(Number(handle));
    },
    pendingCount: () => pending.size,
    async advance(): Promise<void> {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback();
      // Effect resumes the fiber on a microtask after the clock callback.
      for (let i = 0; i < 8; i++) await Promise.resolve();
    },
  };
}

function createHarness(options: HarnessOptions = {}) {
  const timers = createFakeTimers();
  const commands: Record<string, MaintenanceCommand> = {};
  const notifications: Array<{ message: string; severity: string }> = [];
  const statusWrites: Array<{ key: string; text: string | undefined }> = [];
  let pauseCalls = 0;
  let resumeCalls = 0;
  const pi: Pick<ExtensionAPI, "registerCommand"> = {
    registerCommand(name, config) {
      commands[name] = config;
    },
  };
  const status = createMaintenanceStatus(pi, {
    pause: options.pause ?? (() => { pauseCalls++; }),
    resume: options.resume ?? (() => { resumeCalls++; }),
    ...(options.readRemote ? { readRemote: options.readRemote } : {}),
    ...(options.isActive ? { isActive: options.isActive } : {}),
    coalesceMs: options.coalesceMs ?? 5,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  let sessionCounter = 0;
  function makeCtx(overrides: {
    hasUI?: boolean;
    sessionId?: string;
    setStatusThrows?: boolean;
  } = {}) {
    const writes: Array<{ key: string; text: string | undefined }> = [];
    const notes: Array<{ message: string; severity: string }> = [];
    const sessionId = overrides.sessionId ?? `session-${++sessionCounter}`;
    // Minimal Pi context for command and UI tests.
    const ctx = {
      hasUI: overrides.hasUI ?? true,
      sessionManager: { getSessionId: () => sessionId },
      ui: {
        notify: (message: string, severity: string) => {
          notifications.push({ message, severity });
          notes.push({ message, severity });
        },
        ...(overrides.setStatusThrows
          ? {
              setStatus: () => {
                throw new Error("status line unavailable");
              },
            }
          : {
              setStatus: (key: string, text: string | undefined) => {
                statusWrites.push({ key, text });
                writes.push({ key, text });
              },
            }),
      },
    } as unknown as ExtensionContext;
    return { ctx, writes, notes };
  }

  return {
    status,
    command: commands["memory-maintenance"]!,
    commands,
    notifications,
    statusWrites,
    timers,
    makeCtx,
    pauseCalls: () => pauseCalls,
    resumeCalls: () => resumeCalls,
  };
}

async function showStatus(
  command: MaintenanceCommand,
  notifications: Array<{ message: string; severity: string }>,
  ctx: ExtensionContext,
): Promise<string> {
  await command.handler("status", ctx as ExtensionCommandContext);
  return notifications.at(-1)?.message ?? "";
}

describe("maintenance status sanitization", () => {
  it("keeps only fixed phases, safe counters and reason categories", () => {
    const raw: unknown = {
      phase: "failed",
      done: 3.9,
      total: 10,
      reason: "sk-secret prompt text",
      error: "sk-secret prompt text",
      message: "raw provider error",
      path: "/private/token.json",
    };
    const safe = sanitizeMaintenanceProgress(raw, true);

    assert.deepStrictEqual(safe, {
      phase: "failed",
      done: 3,
      total: 10,
      reason: "unknown",
      remote: true,
    });
    assert.equal(JSON.stringify(safe).includes("secret"), false);
    assert.equal(sanitizeMaintenanceProgress({ phase: "mystery", done: 1 }), null);
    assert.deepStrictEqual(
      sanitizeMaintenanceProgress({ phase: "indexing", done: -4, total: Number.NaN }),
      { phase: "indexing", done: 0 },
    );
  });
});

describe("maintenance command registration and controls", () => {
  it("registers memory-maintenance once with completions and session-local help", () => {
    const harness = createHarness();
    assert.deepStrictEqual(Object.keys(harness.commands), ["memory-maintenance"]);
    assert.match(harness.command.description ?? "", /session only/i);
    assert.deepStrictEqual(
      harness.command.getArgumentCompletions?.("re"),
      [{ value: "resume", label: "resume" }],
    );
    assert.equal(harness.command.getArgumentCompletions?.("pause "), null);
  });

  it("reports cold status as inactive without calling the shared reader", async () => {
    let reads = 0;
    const harness = createHarness({
      isActive: () => false,
      readRemote: () => {
        reads++;
        return [];
      },
    });
    const { ctx } = harness.makeCtx();
    harness.status.bind(ctx);

    const output = await showStatus(harness.command, harness.notifications, ctx);
    assert.match(output, /State: active/);
    assert.match(output, /history: inactive/);
    assert.match(output, /memory: inactive/);
    assert.doesNotMatch(output, /unknown/);
    assert.equal(reads, 0);
  });

  it("pauses and resumes idempotently and reports cold pauses without storage access", async () => {
    let reads = 0;
    const harness = createHarness({
      isActive: () => false,
      readRemote: () => {
        reads++;
        return [];
      },
    });
    const { ctx } = harness.makeCtx();

    await harness.command.handler("pause", ctx as ExtensionCommandContext);
    await harness.command.handler("pause", ctx as ExtensionCommandContext);
    assert.equal(harness.status.paused, true);
    assert.equal(harness.pauseCalls(), 1);
    assert.equal(reads, 0);
    assert.match(await showStatus(harness.command, harness.notifications, ctx), /State: paused/);

    await harness.command.handler("resume", ctx as ExtensionCommandContext);
    await harness.command.handler("resume", ctx as ExtensionCommandContext);
    assert.equal(harness.status.paused, false);
    assert.equal(harness.resumeCalls(), 1);
    assert.equal(reads, 0);
  });

  it("shows usage for unknown actions without changing state or running work", async () => {
    const harness = createHarness();
    const { ctx } = harness.makeCtx();
    harness.status.bind(ctx);
    harness.status.report("history", { phase: "indexing", done: 1, total: 4 });
    await harness.timers.advance();

    const before = harness.statusWrites.length;
    await harness.command.handler("wat", ctx as ExtensionCommandContext);
    assert.match(harness.notifications.at(-1)!.message, /Maintenance usage:/);
    assert.equal(harness.notifications.at(-1)!.severity, "warning");
    await harness.command.handler("pause extra", ctx as ExtensionCommandContext);
    assert.match(harness.notifications.at(-1)!.message, /Maintenance usage:/);
    await harness.command.handler("status extra", ctx as ExtensionCommandContext);
    assert.match(harness.notifications.at(-1)!.message, /Maintenance usage:/);

    assert.equal(harness.status.paused, false);
    assert.equal(harness.pauseCalls(), 0);
    assert.equal(harness.statusWrites.length, before);
  });

  it("is case-insensitive and trims action whitespace", async () => {
    const harness = createHarness();
    const { ctx } = harness.makeCtx();
    await harness.command.handler("  PAUSE  ", ctx as ExtensionCommandContext);
    assert.equal(harness.status.paused, true);
    await harness.command.handler(" Resume ", ctx as ExtensionCommandContext);
    assert.equal(harness.status.paused, false);
    assert.equal(harness.pauseCalls(), 1);
    assert.equal(harness.resumeCalls(), 1);
  });

  it("keeps automatic pause local and leaves manual imports running", async () => {
    const remote: RemoteMaintenanceEntry[] = [
      { key: "history", progress: { phase: "indexing", done: 4, total: 10, remote: true } },
    ];
    const harness = createHarness({ readRemote: () => remote, isActive: () => true });
    const { ctx } = harness.makeCtx();
    harness.status.bind(ctx);
    harness.status.report("manual", { phase: "indexing", done: 2, total: 5 });
    await harness.timers.advance();

    await harness.command.handler("pause", ctx as ExtensionCommandContext);
    const output = await showStatus(harness.command, harness.notifications, ctx);

    assert.match(output, /State: paused for this session/);
    assert.match(output, /history \(other session\): indexing 4\/10/);
    assert.match(output, /manual import: indexing 2\/5 \(explicit; pause does not stop it\)/);
    assert.equal(harness.pauseCalls(), 1);
    assert.equal(remote[0]!.progress.phase, "indexing");
  });

  it("discards prior project progress when an explicit idle reset is reported", async () => {
    const harness = createHarness();
    const { ctx } = harness.makeCtx();

    harness.status.report("project", { phase: "consolidating", done: 1, total: 3 });
    assert.match(await showStatus(harness.command, harness.notifications, ctx), /project \(this session\): consolidating 1\/3/);

    harness.status.report("project", { phase: "idle", done: 0 });
    const output = await showStatus(harness.command, harness.notifications, ctx);
    assert.match(output, /project: inactive/);
    assert.doesNotMatch(output, /project \(this session\)/);
  });

  it("renders counters, partial coverage and sanitized failure reasons without raw text", async () => {
    const harness = createHarness();
    const { ctx } = harness.makeCtx();

    harness.status.report("history", { phase: "indexing", done: 12, total: 40 });
    const rawProgress: unknown = {
      phase: "failed",
      done: 2,
      total: 5,
      reason: "provider",
      error: "provider said sk-secret with prompt text",
    };
    harness.status.report("memory", rawProgress as MaintenanceProgress);

    const output = await showStatus(harness.command, harness.notifications, ctx);
    assert.match(output, /history \(this session\): indexing 12\/40 · partial coverage/);
    assert.match(output, /memory \(this session\): failed 2\/5 · reason: provider/);
    assert.doesNotMatch(output, /sk-secret|prompt text|provider said/);
  });
});

describe("maintenance remote visibility", () => {
  it("distinguishes local, remote, recovering and inactive resources", async () => {
    const remoteEntryWithLeak: unknown = {
      key: "history",
      progress: { phase: "indexing", done: 3, total: 10, remote: true, error: "leak" },
    };
    const harness = createHarness({
      isActive: () => true,
      readRemote: () => [
        remoteEntryWithLeak as RemoteMaintenanceEntry,
        { key: "memory", progress: { phase: "consolidating", done: 1, total: 4 } },
        { key: "user", progress: { phase: "recovering", done: 0 } },
      ],
    });
    const { ctx } = harness.makeCtx();
    harness.status.bind(ctx);
    harness.status.report("project", { phase: "discovering", done: 2 });

    const output = await showStatus(harness.command, harness.notifications, ctx);
    assert.match(output, /history \(other session\): indexing 3\/10 · partial coverage/);
    assert.match(output, /memory \(other session\): consolidating 1\/4/);
    assert.match(output, /user \(other session\): recovering 0/);
    assert.match(output, /failure: inactive/);
    assert.match(output, /project \(this session\): discovering 2/);
    assert.doesNotMatch(output, /leak/);
  });

  it("treats a failed shared read as unknown, never complete", async () => {
    const harness = createHarness({
      isActive: () => true,
      readRemote: () => {
        throw new Error("cannot read /private/path with token");
      },
    });
    const { ctx } = harness.makeCtx();
    harness.status.bind(ctx);
    harness.status.report("memory", { phase: "complete", done: 4, total: 4 });

    const output = await showStatus(harness.command, harness.notifications, ctx);
    assert.match(output, /Other sessions: unknown \(shared progress unavailable\)/);
    assert.match(output, /history: unknown \(shared status unavailable\)/);
    assert.match(output, /memory \(this session\): complete 4\/4/);
    assert.doesNotMatch(output, /memory \(other session\)/);
    assert.doesNotMatch(output, /private|token/);
  });

  it("drops an expired remote owner from status even after it was observed", async () => {
    let remote: RemoteMaintenanceEntry[] = [
      { key: "history", progress: { phase: "indexing", done: 5, total: 20, remote: true } },
    ];
    const harness = createHarness({ isActive: () => true, readRemote: () => remote });
    const { ctx } = harness.makeCtx();
    harness.status.bind(ctx);

    assert.match(
      await showStatus(harness.command, harness.notifications, ctx),
      /history \(other session\): indexing 5\/20/,
    );

    remote = [];
    const output = await showStatus(harness.command, harness.notifications, ctx);
    assert.match(output, /history: inactive/);
    assert.doesNotMatch(output, /indexing 5\/20/);
  });

  it("distinguishes a local pause while remote progress continues", async () => {
    let count = 4;
    const harness = createHarness({
      isActive: () => true,
      readRemote: () => [{ key: "history", progress: { phase: "indexing", done: count, total: 10, remote: true } }],
    });
    const { ctx } = harness.makeCtx();
    harness.status.bind(ctx);
    await harness.command.handler("pause", ctx as ExtensionCommandContext);

    assert.match(
      await showStatus(harness.command, harness.notifications, ctx),
      /State: paused for this session/,
    );
    count = 7;
    const output = await showStatus(harness.command, harness.notifications, ctx);
    assert.match(output, /history \(other session\): indexing 7\/10/);
    assert.equal(harness.pauseCalls(), 1);
  });
});


  it("drops a shared read that resolves after shutdown or replacement", async () => {
    const deferred = Promise.withResolvers<RemoteMaintenanceEntry[]>();
    const harness = createHarness({
      isActive: () => true,
      readRemote: () => deferred.promise,
    });
    const { ctx } = harness.makeCtx();
    harness.status.bind(ctx);
    const pending = showStatus(harness.command, harness.notifications, ctx);
    harness.status.close();
    deferred.resolve([{ key: "history", progress: { phase: "indexing", done: 1, total: 2, remote: true } }]);
    await pending;
    assert.equal(harness.notifications.some((entry) => entry.message.includes("indexing 1/2")), false);
  });

describe("maintenance display lifecycle", () => {
  it("coalesces synchronous updates into one namespaced status slot", async () => {
    const harness = createHarness({ coalesceMs: 10 });
    const { ctx, writes } = harness.makeCtx();
    harness.status.bind(ctx);

    harness.status.report("history", { phase: "discovering", done: 1 });
    harness.status.report("history", { phase: "indexing", done: 2, total: 5 });
    harness.status.report("history", { phase: "indexing", done: 3, total: 5 });
    assert.equal(writes.length, 0);
    assert.equal(harness.timers.pendingCount(), 1);

    await harness.timers.advance();
    const texts = writes.filter((write) => write.text !== undefined);
    assert.equal(texts.length, 1);
    assert.equal(writes[0]!.key, MAINTENANCE_STATUS_SLOT);
    assert.match(texts[0]!.text!, /history indexing 3\/5/);
  });

  for (const phase of ["failed", "complete", "paused", "idle"] as const) {
    it(`clears the prompt slot on ${phase} without waiting for shutdown`, async () => {
      const harness = createHarness();
      const { ctx, writes } = harness.makeCtx();
      harness.status.bind(ctx);
      harness.status.report("project", { phase: "consolidating", done: 1 });
      await harness.timers.advance();
      assert.match(writes.at(-1)!.text!, /consolidating/);
      harness.status.report("project", { phase, done: 0 });
      assert.deepEqual(writes.at(-1), { key: MAINTENANCE_STATUS_SLOT, text: undefined });
      await harness.timers.advance();
      assert.equal(writes.at(-1)!.text, undefined);
      if (phase === "failed") {
        assert.match(await showStatus(harness.command, harness.notifications, ctx), /project .*failed/);
      }
    });
  }

  it("keeps remote contention silent and clears only finished local work", async () => {
    const harness = createHarness();
    const { ctx, writes } = harness.makeCtx();
    harness.status.bind(ctx);
    harness.status.report("failure", { phase: "consolidating", done: 1, remote: true });
    await harness.timers.advance();
    assert.equal(writes.length, 0);
    harness.status.report("history", { phase: "indexing", done: 1, total: 3 });
    harness.status.report("project", { phase: "consolidating", done: 1 });
    await harness.timers.advance();
    harness.status.report("project", { phase: "failed", reason: "deadline", done: 1 });
    assert.match(writes.at(-1)!.text!, /history indexing/);
    assert.doesNotMatch(writes.at(-1)!.text!, /failure|deadline|project/);
    await harness.command.handler("pause", ctx as ExtensionCommandContext);
    assert.equal(writes.at(-1)!.text, undefined);
    await harness.command.handler("resume", ctx as ExtensionCommandContext);
    assert.equal(writes.at(-1)!.text, undefined);
    assert.doesNotMatch(await showStatus(harness.command, harness.notifications, ctx), /history .*paused/);
  });

  it("falls back to notifications when the status line is missing or throws", async () => {
    const harness = createHarness({ coalesceMs: 1 });
    const { ctx } = harness.makeCtx({ hasUI: false });
    harness.status.bind(ctx);
    harness.status.report("history", { phase: "indexing", done: 1, total: 2 });
    await harness.timers.advance();
    assert.ok(harness.notifications.some((entry) => /Maintenance:/.test(entry.message)));
    assert.match(harness.notifications.at(-1)!.message, /history indexing 1\/2/);
    const count = harness.notifications.length;
    harness.status.report("history", { phase: "indexing", done: 2, total: 2 });
    await harness.timers.advance();
    harness.status.report("history", { phase: "complete", done: 2, total: 2 });
    assert.equal(harness.notifications.length, count);

    const throwing = createHarness({ coalesceMs: 1 });
    const { ctx: throwingCtx } = throwing.makeCtx({ setStatusThrows: true });
    assert.doesNotThrow(() => throwing.status.bind(throwingCtx));
    throwing.status.report("memory", { phase: "consolidating", done: 1, total: 3 });
    await throwing.timers.advance();
    assert.ok(throwing.notifications.some((entry) => /Maintenance:/.test(entry.message)));
  });

  it("clears the old slot and fences pending updates on replacement", async () => {
    const harness = createHarness({ coalesceMs: 30 });
    const first = harness.makeCtx({ sessionId: "first" });
    const second = harness.makeCtx({ sessionId: "second" });
    harness.status.bind(first.ctx);
    harness.status.report("history", { phase: "indexing", done: 1, total: 10 });

    harness.status.bind(second.ctx);
    assert.deepStrictEqual(first.writes.at(-1), { key: MAINTENANCE_STATUS_SLOT, text: undefined });

    const firstWriteCount = first.writes.length;
    await harness.timers.advance();
    assert.equal(first.writes.length, firstWriteCount, "old session cannot update its status line");

    harness.status.report("history", { phase: "indexing", done: 2, total: 10 });
    await harness.timers.advance();
    assert.ok(second.writes.some((write) => write.text?.includes("history indexing 2/10")));
    assert.equal(first.writes.length, firstWriteCount);
  });

  it("tidies up on close and ignores late callbacks", async () => {
    const harness = createHarness({ coalesceMs: 1 });
    const { ctx, writes } = harness.makeCtx();
    harness.status.bind(ctx);
    harness.status.report("history", { phase: "indexing", done: 1, total: 2 });
    await harness.timers.advance();
    assert.ok(writes.some((write) => write.text?.includes("indexing 1/2")));

    const closed = harness.status.close();
    assert.equal(closed, undefined);
    assert.deepStrictEqual(writes.at(-1), { key: MAINTENANCE_STATUS_SLOT, text: undefined });
    harness.status.close();

    const before = writes.length;
    harness.status.report("history", { phase: "indexing", done: 2, total: 2 });
    await harness.timers.advance();
    assert.equal(writes.length, before);
  });

  it("never lets a throwing UI or callback cancel maintenance", async () => {
    const harness = createHarness({
      coalesceMs: 1,
      pause: () => {
        throw new Error("owner failure with secret");
      },
    });
    const { ctx } = harness.makeCtx({ setStatusThrows: true });
    assert.doesNotThrow(() => harness.status.bind(ctx));
    assert.doesNotThrow(() => harness.status.report("history", { phase: "indexing", done: 1 }));
    await harness.timers.advance();
    await assert.doesNotReject(() => harness.command.handler("pause", ctx as ExtensionCommandContext));
    assert.equal(harness.status.paused, true);
    assert.equal(harness.notifications.some((entry) => entry.message.includes("secret")), false);
  });
});
