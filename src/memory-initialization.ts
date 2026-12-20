import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import { runAbortable } from "./effect/boundary.ts";
import { DATABASE_CLOSED_MESSAGE } from "./constants.ts";
import { measureStorageTool } from "./lifecycle-timing.ts";

type MemoryContext = Pick<ExtensionContext, "cwd">;
export type EnsureMemoryReady = (ctx: MemoryContext, signal?: AbortSignal) => Promise<void>;

export interface MemoryInitializer {
  isReady(): boolean;
  ensure(ctx?: MemoryContext, signal?: AbortSignal): Promise<void>;
  run<T>(ctx: MemoryContext, work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  close(): Promise<void>;
}

class MemorySessionClosed extends Data.TaggedError("MemorySessionClosed")<{
  readonly message: string;
}> {}

function closedError(): MemorySessionClosed {
  return new MemorySessionClosed({ message: DATABASE_CLOSED_MESSAGE });
}

interface InitializationState {
  readonly scope: Scope.Closeable;
  initialized: boolean;
  ready: boolean;
  closed: boolean;
  pending: Fiber.Fiber<void, unknown> | undefined;
  readonly active: Set<Fiber.Fiber<unknown, unknown>>;
}

function track(state: InitializationState, fiber: Fiber.Fiber<unknown, unknown>): void {
  state.active.add(fiber);
  fiber.addObserver(() => state.active.delete(fiber));
}

const initializeProgram = Effect.fn("memoryInitialization.initialize")(function* (
  state: InitializationState,
  initialize: (ctx?: MemoryContext) => Promise<void>,
  ctx: MemoryContext | undefined,
) {
  yield* Effect.tryPromise({ try: () => initialize(ctx), catch: error => error });
  state.initialized = true;
});

const prepareProgram = Effect.fn("memoryInitialization.prepare")(function* (
  state: InitializationState,
  initFiber: Fiber.Fiber<void, unknown> | undefined,
  prepare: ((ctx: MemoryContext) => Promise<void>) | undefined,
  ctx: MemoryContext | undefined,
) {
  if (initFiber) yield* Fiber.join(initFiber);
  if (ctx && prepare) {
    yield* Effect.tryPromise({ try: () => prepare(ctx), catch: error => error });
  }
  state.ready = true;
});

const ensureProgram = Effect.fn("memoryInitialization.ensure")(function* (
  state: InitializationState,
  initialize: (ctx?: MemoryContext) => Promise<void>,
  prepare: ((ctx: MemoryContext) => Promise<void>) | undefined,
  ctx: MemoryContext | undefined,
  signal: AbortSignal | undefined,
) {
  if (state.closed) return yield* Effect.fail(closedError());
  let initFiber = state.pending;
  if (!state.initialized && !initFiber) {
    initFiber = yield* Effect.forkIn(initializeProgram(state, initialize, ctx), state.scope, {
      startImmediately: true,
    });
    state.pending = initFiber;
    track(state, initFiber);
    initFiber.addObserver(() => {
      if (state.pending === initFiber) state.pending = undefined;
    });
  }
  const preparation = yield* Effect.forkIn(prepareProgram(state, initFiber, prepare, ctx), state.scope, {
    startImmediately: true,
  });
  track(state, preparation);
  yield* Fiber.join(preparation);
  if (signal?.aborted) return yield* Effect.interrupt;
  if (state.closed) return yield* Effect.fail(closedError());
});

const runProgram = Effect.fn("memoryInitialization.run")(function* <T>(
  state: InitializationState,
  work: () => Promise<T>,
): Effect.fn.Return<T, unknown> {
  const fiber = yield* Effect.forkIn(
    Effect.tryPromise({ try: work, catch: error => error }),
    state.scope,
    { startImmediately: true },
  );
  track(state, fiber);
  return yield* Fiber.join(fiber);
});

const closeProgram = Effect.fn("memoryInitialization.close")(function* (state: InitializationState) {
  const active = [...state.active];
  if (active.length > 0) yield* Fiber.awaitAll(active);
  yield* Scope.close(state.scope, Exit.void);
});

/** Own initialization, per-use preparation and operations through shutdown. */
export function createMemoryInitializer(
  initialize: (ctx?: MemoryContext) => Promise<void>,
  prepare?: (ctx: MemoryContext) => Promise<void>,
): MemoryInitializer {
  const state: InitializationState = {
    scope: Scope.makeUnsafe(),
    initialized: false,
    ready: false,
    closed: false,
    pending: undefined,
    active: new Set(),
  };

  async function ensure(ctx?: MemoryContext, signal?: AbortSignal): Promise<void> {
    if (state.closed) throw closedError();
    return runAbortable(ensureProgram(state, initialize, prepare, ctx, signal), signal);
  }

  async function run<T>(ctx: MemoryContext, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await ensure(ctx, signal);
    if (state.closed) throw closedError();
    signal?.throwIfAborted();
    return runAbortable(runProgram(state, work));
  }

  async function close(): Promise<void> {
    state.closed = true;
    await runAbortable(closeProgram(state));
  }

  return {
    isReady: () => state.ready,
    ensure,
    run,
    close,
  };
}

/** Guard memory entry points without changing schemas, rendering or events. */
export function withMemoryInitialization(
  pi: ExtensionAPI,
  initialization: Pick<MemoryInitializer, "run">,
): ExtensionAPI {
  return {
    ...pi,
    registerTool(tool) {
      pi.registerTool({
        ...tool,
        async execute(id, params, signal, onUpdate, ctx) {
          return measureStorageTool(tool.name, () =>
            initialization.run(ctx, () => tool.execute(id, params, signal, onUpdate, ctx), signal),
          );
        },
      });
    },
    registerCommand(name, options) {
      pi.registerCommand(name, {
        ...options,
        async handler(args, ctx) {
          return initialization.run(ctx, () => options.handler(args, ctx));
        },
      });
    },
  };
}
