/**
 * Cross-session consolidation leases.
 *
 * The lease key is derived from the exact canonical storage identity, target
 * and tool target — never the working directory — so two sessions pointing at
 * the same Markdown file contend for the same owner while distinct project
 * stores consolidate independently.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { MemoryStore } from "./memory-store.ts";
import { AtomicLockCoordinator, type AtomicLockLease } from "./atomic-lock-coordinator.ts";
import { AGENT_ROOT } from "../paths.ts";

export type ConsolidationMemoryTarget = "memory" | "user" | "failure";
export type ConsolidationToolTarget = ConsolidationMemoryTarget | "project";

export const CONSOLIDATION_LOCK_STALE_MS = 45_000;
export const CONSOLIDATION_LOCK_HEARTBEAT_MS = 10_000;
export const CONSOLIDATION_LOCK_WAIT_MS = 5_000;
export const CONSOLIDATION_LOCK_POLL_MS = 50;
export const CONSOLIDATION_LOCK_ENV = "PI_HERMES_CONSOLIDATION_LOCK_DIR";
export const CONSOLIDATION_LOCK_WAIT_ENV = "PI_HERMES_CONSOLIDATION_LOCK_WAIT_MS";
export const CONSOLIDATION_LOCK_STALE_ENV = "PI_HERMES_CONSOLIDATION_LOCK_STALE_MS";

export interface ConsolidationLockContext {
  storageIdentity: string;
  root: string;
  coordinator: AtomicLockCoordinator;
  key: string;
}

export interface ConsolidationLease {
  readonly token: string;
  readonly key: string;
  readonly context: ConsolidationLockContext;
  release: () => Effect.Effect<void>;
  /** True while this token owns its lease row and the lease is fresh. */
  isOwner: () => boolean;
  /** True once the heartbeat observed a takeover. */
  isLost: () => boolean;
  onLost: (listener: () => void) => () => void;
}

export interface ConsolidationLeaseAttempt {
  lease: ConsolidationLease | null;
  contended: boolean;
  waitedMs: number;
}

export function consolidationLockRoot(): string {
  return process.env[CONSOLIDATION_LOCK_ENV]?.trim()
    || path.join(AGENT_ROOT, "pi-hermes-memory", ".consolidation-locks");
}

export function consolidationLockDbPath(): string {
  return path.join(consolidationLockRoot(), "locks.sqlite");
}

export function consolidationLockStaleMs(): number {
  const configured = Number(process.env[CONSOLIDATION_LOCK_STALE_ENV]);
  return Number.isFinite(configured) && configured > 0 ? configured : CONSOLIDATION_LOCK_STALE_MS;
}

export function consolidationLockHeartbeatMs(staleMs: number = consolidationLockStaleMs()): number {
  return Math.max(25, Math.min(CONSOLIDATION_LOCK_HEARTBEAT_MS, Math.floor(staleMs / 3)));
}

function sanitizeLockPart(value: string): string {
  return value.replace(/[^a-z0-9._-]+/gi, "_").slice(0, 80) || "unknown";
}

export function consolidationLockKey(
  target: ConsolidationMemoryTarget,
  toolTarget: ConsolidationToolTarget,
  storageIdentity: string,
): string {
  const storageHash = createHash("sha256").update(storageIdentity).digest("hex");
  return `${sanitizeLockPart(toolTarget)}:${sanitizeLockPart(target)}:${storageHash}`;
}

export function consolidationLockContextFor(
  storageIdentity: string,
  target: ConsolidationMemoryTarget,
  toolTarget: ConsolidationToolTarget,
): ConsolidationLockContext {
  const root = consolidationLockRoot();
  return {
    storageIdentity,
    root,
    coordinator: AtomicLockCoordinator.shared(consolidationLockDbPath()),
    key: consolidationLockKey(target, toolTarget, storageIdentity),
  };
}

export function consolidationLockWaitMs(): number {
  const configured = Number(process.env[CONSOLIDATION_LOCK_WAIT_ENV]);
  return Number.isFinite(configured) && configured >= 0 ? configured : CONSOLIDATION_LOCK_WAIT_MS;
}

export const wrapConsolidationLease = Effect.fn("consolidation.wrapLease")(function* (
  context: ConsolidationLockContext,
  held: AtomicLockLease,
) {
  let lost = false;
  const listeners = new Set<() => void>();
  const markLost = () => {
    if (lost) return;
    lost = true;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A listener failure must not break lease cleanup.
      }
    }
  };

  const staleMs = consolidationLockStaleMs();
  const heartbeatMs = consolidationLockHeartbeatMs(staleMs);
  const heartbeat = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(heartbeatMs);
      let renewed = true;
      try {
        renewed = held.renew();
      } catch {
        // A transient lock-db error must not drop a healthy lease; the next
        // beat retries. A definite takeover returns false.
      }
      if (!renewed) {
        markLost();
        return;
      }
    }
  });
  const heartbeatFiber = yield* Effect.forkChild(heartbeat);
  const isOwner = (): boolean => {
    try {
      return context.coordinator.isCurrentOwner(context.key, held.token, consolidationLockStaleMs());
    } catch {
      return false;
    }
  };

  const lease: ConsolidationLease = {
    token: held.token,
    key: context.key,
    context,
    release: () => Effect.gen(function* () {
      yield* Fiber.interrupt(heartbeatFiber);
      yield* Effect.sync(() => {
        try {
          // Token-fenced: a replaced owner cannot delete a successor's row.
          held.release();
        } catch {
          // Best-effort cleanup; pending release retries own failures.
        }
      });
    }),
    isOwner,
    isLost: () => lost || !isOwner(),
    onLost: (listener) => {
      if (lost) {
        listener();
        return () => {};
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return lease;
});

const resolveConsolidationLockContext = Effect.fn("consolidation.resolveLockContext")(function* (
  store: MemoryStore,
  target: ConsolidationMemoryTarget,
  toolTarget: ConsolidationToolTarget,
) {
  const storageIdentity = yield* Effect.tryPromise({
    try: () => store.getStorageIdentity(target),
    catch: error => error,
  });
  const context = consolidationLockContextFor(storageIdentity, target, toolTarget);
  yield* Effect.tryPromise({
    try: () => fs.mkdir(context.root, { recursive: true }),
    catch: error => error,
  });
  return context;
});

/**
 * One synchronous atomic lease attempt. Only call after a cheap freshness
 * check showed no fresh owner, and for automatic sweeps only while holding the
 * target's Markdown mutation lock so takeover serializes with commit.
 */
export function tryAcquireRawConsolidationLease(context: ConsolidationLockContext): AtomicLockLease | null {
  return context.coordinator.tryAcquire(context.key, { staleMs: consolidationLockStaleMs() });
}

/** One atomic lease attempt on an already-resolved key. Null means busy. */
export const tryAcquireConsolidationLease = Effect.fn("consolidation.tryAcquireLease")(function* (
  context: ConsolidationLockContext,
) {
  const held = yield* Effect.sync(() => tryAcquireRawConsolidationLease(context));
  if (!held) return null;
  return yield* wrapConsolidationLease(context, held);
});

/** Legacy acquisition for explicit/manual and cap-enforced paths: poll briefly. */
export const acquireConsolidationLease = Effect.fn("consolidation.acquireLease")(function* (
  store: MemoryStore,
  target: ConsolidationMemoryTarget,
  toolTarget: ConsolidationToolTarget,
  options: { waitMs?: number; pollMs?: number } = {},
): Effect.fn.Return<ConsolidationLeaseAttempt & { context: ConsolidationLockContext }, unknown> {
  const context = yield* resolveConsolidationLockContext(store, target, toolTarget);
  const startedAt = yield* Clock.currentTimeMillis;
  let lease = yield* tryAcquireConsolidationLease(context);
  const contended = lease === null;
  if (!lease) {
    const deadline = startedAt + (options.waitMs ?? consolidationLockWaitMs());
    const pollMs = options.pollMs ?? CONSOLIDATION_LOCK_POLL_MS;
    while (!lease && (yield* Clock.currentTimeMillis) < deadline) {
      yield* Effect.sleep(pollMs);
      lease = yield* tryAcquireConsolidationLease(context);
    }
  }
  const waitedMs = (yield* Clock.currentTimeMillis) - startedAt;
  return { lease, contended, waitedMs, context };
});
