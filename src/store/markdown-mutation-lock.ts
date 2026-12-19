import * as path from "node:path";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import { runAbortable } from "../effect/boundary.js";
import { AtomicLockCoordinator, type AtomicLockLease } from "./atomic-lock-coordinator.js";
import { canonicalStoragePath } from "./canonical-storage-path.js";

const MUTATION_WAIT_MS = 5_000;
const MUTATION_STALE_MS = 300_000;

export async function canonicalMarkdownIdentity(filePath: string): Promise<string> {
  return canonicalStoragePath(filePath);
}

const acquire = Effect.fn("markdown.acquire")(function* (filePath: string) {
  const identity = yield* Effect.tryPromise({ try: () => canonicalMarkdownIdentity(filePath), catch: error => error });
  const coordinator = AtomicLockCoordinator.shared(path.join(path.dirname(path.dirname(identity)), ".pi-hermes-locks.sqlite"));
  const key = `mutation:${identity}`;
  const deadline = (yield* Clock.currentTimeMillis) + MUTATION_WAIT_MS;
  while (true) {
    const lease = coordinator.tryAcquire(key, { staleMs: MUTATION_STALE_MS });
    if (lease) return lease;
    if ((yield* Clock.currentTimeMillis) >= deadline) {
      return yield* Effect.fail(new Error(`Memory mutation already in progress for ${identity}`));
    }
    yield* Effect.sleep(10);
  }
});

export function acquireMarkdownMutationLock(filePath: string): Promise<AtomicLockLease> {
  return runAbortable(acquire(filePath));
}

export async function withMarkdownMutationLock<T>(filePath: string, operation: () => Promise<T> | T): Promise<T> {
  return runAbortable(Effect.acquireUseRelease(
    acquire(filePath),
    () => Effect.tryPromise({ try: async () => operation(), catch: error => error }),
    lease => Effect.sync(() => lease.release()),
  ));
}
