/**
 * The Promise boundary between Pi's callback API and Effect programs.
 *
 * Two kinds of interruption reach this boundary:
 * - the caller's `AbortSignal` aborted: reject with `signal.reason`, which is
 *   what Pi callers and existing tests expect (plain `Effect.runPromise`
 *   rejects with a generic "All fibers interrupted" error);
 * - the extension shut down (runtime disposal, `TaskOwner.close`): reject with
 *   the closed-session error that callers already recognise.
 *
 * Typed failures reject with the failure instance itself, so error messages
 * and classes reach the caller unchanged.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { DATABASE_CLOSED_MESSAGE } from "../constants.ts";

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Memory operation aborted");
}

function settle<A, E>(exit: Exit.Exit<A, E>, signal: AbortSignal | undefined): A {
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.hasInterruptsOnly(exit.cause)) {
    throw signal?.aborted ? abortReason(signal) : new Error(DATABASE_CLOSED_MESSAGE);
  }
  throw Cause.squash(exit.cause);
}

/** Runs `effect` as a Promise, mapping interruption and failures as described above. */
export async function runAbortable<A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
  if (signal?.aborted) throw abortReason(signal);
  return settle(await Effect.runPromiseExit(effect, signal ? { signal } : undefined), signal);
}

/**
 * Owns the background work of one extension instance. Work started through it
 * can be awaited with a time limit and is interrupted on `close`, so nothing
 * outlives the session that started it.
 */
export interface TaskOwner {
  /** Starts `effect` in the background. Failures are reported to `onError`, never thrown. */
  fork<A, E>(effect: Effect.Effect<A, E>, onError?: (error: unknown) => void): void;
  /** Runs `effect` as tracked work and returns its result, like `runAbortable`. */
  run<A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A>;
  /** Number of tracked fibers still running. */
  readonly size: number;
  /** Waits up to `timeoutMs` for tracked work to finish. Resolves `true` when it all finished. */
  drain(timeoutMs: number): Promise<boolean>;
  /** Interrupts tracked work and waits for its cleanup. Later `fork`/`run` calls are rejected. */
  close(): Promise<void>;
}

export function makeTaskOwner(): TaskOwner {
  const fibers = new Set<Fiber.Fiber<unknown, unknown>>();
  let closed = false;

  const track = <A, E>(effect: Effect.Effect<A, E>): Fiber.Fiber<A, E> => {
    const fiber = Effect.runFork(effect);
    fibers.add(fiber);
    fiber.addObserver(() => fibers.delete(fiber));
    return fiber;
  };

  return {
    fork(effect, onError) {
      if (closed) return;
      const fiber = track(effect);
      fiber.addObserver((exit) => {
        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) onError?.(Cause.squash(exit.cause));
      });
    },
    async run(effect, signal) {
      if (signal?.aborted) throw abortReason(signal);
      if (closed) throw new Error(DATABASE_CLOSED_MESSAGE);
      const fiber = track(effect);
      const onAbort = () => fiber.interruptUnsafe();
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return settle(await Effect.runPromise(Fiber.await(fiber)), signal);
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
    get size() {
      return fibers.size;
    },
    async drain(timeoutMs) {
      if (fibers.size === 0) return true;
      const finished = await Effect.runPromise(
        Fiber.awaitAll([...fibers]).pipe(Effect.timeoutOption(timeoutMs)),
      );
      return finished._tag === "Some" && fibers.size === 0;
    },
    async close() {
      closed = true;
      await Effect.runPromise(Fiber.interruptAll([...fibers]));
    },
  };
}
