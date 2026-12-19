import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { makeTaskOwner, runAbortable } from "../../src/effect/boundary.js";
import { DATABASE_CLOSED_MESSAGE, isDatabaseClosedError } from "../../src/store/db.js";
import { withTimeSeams } from "../../src/effect/clock.js";

class StoreLocked extends Data.TaggedError("StoreLocked")<{ readonly message: string }> {}

describe("runAbortable", () => {
  it("rejects with the abort reason when the caller's signal aborts mid-run", async () => {
    const controller = new AbortController();
    const reason = new Error("Memory initialization cancelled");
    const run = runAbortable(Effect.never, controller.signal);
    controller.abort(reason);
    await assert.rejects(run, (error) => error === reason);
  });

  it("rejects before running when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled early"));
    let ran = false;
    await assert.rejects(runAbortable(Effect.sync(() => { ran = true; }), controller.signal), /cancelled early/);
    assert.equal(ran, false);
  });

  it("rejects an interruption without a caller abort as the closed-session error", async () => {
    await assert.rejects(runAbortable(Effect.interrupt), (error) => isDatabaseClosedError(error));
  });

  it("rejects with the typed failure instance, message intact", async () => {
    const failure = new StoreLocked({ message: "Memory mutation already in progress for x" });
    await assert.rejects(runAbortable(Effect.fail(failure)), (error) => error === failure && error instanceof Error);
  });
});

describe("makeTaskOwner", () => {
  it("drains finished work and reports background failures without throwing", async () => {
    const owner = makeTaskOwner();
    const errors: unknown[] = [];
    owner.fork(Effect.fail(new StoreLocked({ message: "busy" })), (error) => errors.push(error));
    owner.fork(Effect.sleep("5 millis"));
    assert.equal(await owner.drain(1_000), true);
    assert.equal(owner.size, 0);
    assert.deepEqual(errors.map((error) => (error as StoreLocked).message), ["busy"]);
  });

  it("drain gives up after the limit while work is still running", async () => {
    const owner = makeTaskOwner();
    owner.fork(Effect.never);
    assert.equal(await owner.drain(10), false);
    await owner.close();
    assert.equal(owner.size, 0);
  });

  it("close interrupts running work, runs its cleanup, and rejects pending and later runs as shut down", async () => {
    const owner = makeTaskOwner();
    let cleaned = false;
    const pending = owner.run(Effect.never.pipe(Effect.ensuring(Effect.sync(() => { cleaned = true; }))));
    await nextTurn();
    await owner.close();
    await assert.rejects(pending, new RegExp(DATABASE_CLOSED_MESSAGE));
    assert.equal(cleaned, true);
    await assert.rejects(owner.run(Effect.succeed(1)), (error) => isDatabaseClosedError(error));
  });

  it("run rejects with the abort reason when its signal aborts", async () => {
    const owner = makeTaskOwner();
    const controller = new AbortController();
    const pending = owner.run(Effect.never, controller.signal);
    controller.abort(new Error("Esc pressed"));
    await assert.rejects(pending, /Esc pressed/);
    assert.equal(owner.size, 0);
  });
});

describe("withTimeSeams", () => {
  it("drives Effect.timeout from injected now/setTimeout", async () => {
    let now = 1_000;
    const pending: Array<{ callback: () => void; at: number }> = [];
    const seams = {
      now: () => now,
      setTimeoutFn: (callback: () => void, ms: number) => pending.push({ callback, at: now + ms }),
    };
    const run = runAbortable(withTimeSeams(Effect.never.pipe(Effect.timeout("60 seconds"), Effect.result), seams));
    await nextTurn();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].at, 61_000);
    now = pending[0].at;
    pending[0].callback();
    assert.equal((await run)._tag, "Failure");
  });

  it("never schedules a timer for a non-finite sleep, like Effect's default clock", async () => {
    const delays: number[] = [];
    const seams = { now: () => 0, setTimeoutFn: (_callback: () => void, ms: number) => delays.push(ms) };
    const owner = makeTaskOwner();
    owner.fork(withTimeSeams(Effect.sleep(Infinity), seams));
    await nextTurn();
    assert.equal(owner.size, 1);
    await owner.close();
    assert.deepEqual(delays, []);
  });

  it("splits sleeps longer than Node's 2^31-1 ms timer limit", async () => {
    const delays: number[] = [];
    const seams = { setTimeoutFn: (callback: () => void, ms: number) => { delays.push(ms); queueMicrotask(callback); } };
    await runAbortable(withTimeSeams(Effect.sleep(2_147_483_647 + 5), seams));
    assert.deepEqual(delays, [2_147_483_647, 5]);
  });
});
