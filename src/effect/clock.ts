/**
 * A `Clock` backed by injectable time functions.
 *
 * Several modules accept `now` / `setTimeoutFn` options so tests can drive
 * time by hand. Effect code reads time only through `Clock`; providing this
 * clock keeps those options working: `Effect.sleep`, `Effect.timeout` and
 * `Clock.currentTimeMillis` all go through the injected functions.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export interface TimeSeams {
  /** Wall-clock milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Timer scheduler. Defaults to the global `setTimeout`. */
  readonly setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  /** Cancels a timer returned by `setTimeoutFn`. Without it, an interrupted sleep leaves the injected timer to fire harmlessly. */
  readonly clearTimeoutFn?: (handle: unknown) => void;
}

// Node rejects (and fires immediately) delays above 2^31 - 1 ms.
const MAX_TIMER_MS = 2_147_483_647;

export function clockFromSeams(seams: TimeSeams = {}): Clock.Clock {
  const now = seams.now ?? Date.now;
  const { setTimeoutFn, clearTimeoutFn } = seams;
  const nanos = (): bigint => BigInt(Math.trunc(now())) * 1_000_000n;
  // Monotonic time follows the injected `now` so tests stay consistent; otherwise wall-clock jumps must not leak in.
  const monotonic = seams.now === undefined ? () => process.hrtime.bigint() : nanos;

  // Same semantics as Effect's default clock: a non-finite sleep never wakes.
  const sleepMillis = (millis: number): Effect.Effect<void> =>
    !Number.isFinite(millis) ? Effect.never : Effect.callback<void>((resume) => {
      const step = Math.min(Math.max(millis, 0), MAX_TIMER_MS);
      const wake = () => resume(millis > MAX_TIMER_MS ? sleepMillis(millis - MAX_TIMER_MS) : Effect.void);
      if (setTimeoutFn === undefined) {
        const handle = setTimeout(wake, step);
        return Effect.sync(() => clearTimeout(handle));
      }
      const handle = setTimeoutFn(wake, step);
      return Effect.sync(() => clearTimeoutFn?.(handle));
    });

  return {
    currentTimeMillisUnsafe: now,
    currentTimeMillis: Effect.sync(now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: monotonic,
    monotonicTimeNanos: Effect.sync(monotonic),
    sleep: (duration: Duration.Duration) => sleepMillis(Duration.toMillis(duration)),
  };
}

/** Only the initial delay uses the injected scheduler. Shutdown waits use real time. */
export const delayAndRun = Effect.fn('index.delayAndRun')(function* (
  delayMs: number, setTimeoutFn: TimeSeams['setTimeoutFn'], run: () => void,
) {
  yield* withTimeSeams(Effect.sleep(delayMs), { setTimeoutFn });
  yield* Effect.sync(run);
});

export const waitForIndex = Effect.fn('index.wait')(function* (promise: Promise<void>, timeoutMs: number) {
  return yield* Effect.timeoutOrElse(Effect.promise(() => promise).pipe(Effect.as(true)), {
    duration: timeoutMs, orElse: () => Effect.succeed(false),
  });
});

/** Runs `effect` with time taken from `seams` when any seam is given. */
export const withTimeSeams = <A, E, R>(effect: Effect.Effect<A, E, R>, seams: TimeSeams): Effect.Effect<A, E, R> =>
  seams.now === undefined && seams.setTimeoutFn === undefined && seams.clearTimeoutFn === undefined
    ? effect
    : Effect.provideService(effect, Clock.Clock, clockFromSeams(seams));
