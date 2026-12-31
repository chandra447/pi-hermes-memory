import * as path from "node:path";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import { runAbortable } from "../effect/boundary.ts";
import { AtomicLockCoordinator, type AtomicLockLease } from "./atomic-lock-coordinator.ts";
import { canonicalStoragePath, canonicalStoragePathSync } from "./canonical-storage-path.ts";

const MUTATION_WAIT_MS = 5_000;
const MUTATION_STALE_MS = 300_000;

export async function canonicalMarkdownIdentity(filePath: string): Promise<string> {
  return canonicalStoragePath(filePath);
}

function mutationLock(identity: string) {
  const dbPath = path.join(path.dirname(path.dirname(identity)), ".pi-hermes-locks.sqlite");
  return { dbPath, key: `mutation:${identity}` };
}

/** Synchronous startup migration must defer rather than poll a held lease. */
export function tryAcquireMarkdownMutationLock(filePath: string): AtomicLockLease | null {
  const { dbPath, key } = mutationLock(canonicalStoragePathSync(filePath));
  return AtomicLockCoordinator.shared(dbPath).tryAcquire(key, { staleMs: MUTATION_STALE_MS });
}

const acquire = Effect.fn("markdown.acquire")(function* (filePath: string) {
  const identity = yield* Effect.tryPromise({ try: () => canonicalMarkdownIdentity(filePath), catch: error => error });
  const { dbPath, key } = mutationLock(identity);
  const deadline = (yield* Clock.currentTimeMillis) + MUTATION_WAIT_MS;
  let releaseWaiter: (() => void) | undefined;

  const waitForLease = Effect.gen(function* () {
    while (true) {
      const coordinator = AtomicLockCoordinator.shared(dbPath);
      const lease = coordinator.tryAcquire(key, { staleMs: MUTATION_STALE_MS });
      if (lease) return lease;
      // Keep the shared handle alive across retries if the last Pi session closes.
      releaseWaiter ??= AtomicLockCoordinator.registerSession();
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        return yield* Effect.fail(new Error(`Memory mutation already in progress for ${identity}`));
      }
      yield* Effect.sleep(10);
    }
  });

  return yield* Effect.ensuring(waitForLease, Effect.sync(() => releaseWaiter?.()));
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
