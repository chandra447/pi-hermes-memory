import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AtomicLockCoordinator, type AtomicLockLease } from "../../src/store/atomic-lock-coordinator.js";
import {
  acquireMarkdownMutationLock,
  canonicalMarkdownIdentity,
  withMarkdownMutationLock,
} from "../../src/store/markdown-mutation-lock.js";
import { rmTestDirSync } from "../helpers/cleanup.js";

/** Reads the coordinator's private cached handle for leak assertions. */
function cachedDb(coordinator: AtomicLockCoordinator): unknown {
  return (coordinator as unknown as { cachedDb: unknown }).cachedDb;
}

describe("markdown mutation lock", () => {
  it("waits out a concurrent lock-database bootstrap without losing the mutation", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "markdown-bootstrap-"));
    t.after(() => rmTestDirSync(root));
    // Inject the transient first-open failure before the coordinator has a handle.
    const prototype = AtomicLockCoordinator.prototype as unknown as { open(): unknown };
    t.mock.method(prototype, "open", () => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    }, { times: 1 });
    const target = path.join(root, "memory", "MEMORY.md");
    let writes = 0;
    await withMarkdownMutationLock(target, () => { writes++; });
    assert.equal(writes, 1);
  });

  it("preserves a committed result and recovers release before the next acquire", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "markdown-lock-test-"));
    const filePath = path.join(tmpDir, "memory", "MEMORY.md");
    const prototype = AtomicLockCoordinator.prototype as any;
    const originalDeleteOwnedLock = prototype.deleteOwnedLock;
    let deleteAttempts = 0;
    prototype.deleteOwnedLock = function (key: string, token: string): void {
      deleteAttempts++;
      if (deleteAttempts <= 3) throw new Error("injected release failure");
      return originalDeleteOwnedLock.call(this, key, token);
    };

    try {
      const first = await withMarkdownMutationLock(filePath, async () => "committed");
      assert.equal(first, "committed");

      const second = await withMarkdownMutationLock(filePath, async () => "next mutation");
      assert.equal(second, "next mutation");
      assert.ok(deleteAttempts >= 4);
    } finally {
      prototype.deleteOwnedLock = originalDeleteOwnedLock;
      rmTestDirSync(tmpDir);
    }
  });

  it("keeps a contended acquisition on the shared coordinator across last-session teardown", async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "markdown-lock-teardown-"));
    const filePath = path.join(tmpDir, "memory", "MEMORY.md");
    const identity = await canonicalMarkdownIdentity(filePath);
    const dbPath = path.join(path.dirname(path.dirname(identity)), ".pi-hermes-locks.sqlite");
    const releaseSession = AtomicLockCoordinator.registerSession();
    let holder: AtomicLockLease | undefined;

    try {
      const shared = AtomicLockCoordinator.shared(dbPath);
      holder = await acquireMarkdownMutationLock(filePath);
      const waiting = Promise.withResolvers<void>();
      const originalTryAcquire = AtomicLockCoordinator.prototype.tryAcquire;
      t.mock.method(
        AtomicLockCoordinator.prototype,
        "tryAcquire",
        function (this: AtomicLockCoordinator, key: string, options: { staleMs: number }) {
          const lease = originalTryAcquire.call(this, key, options);
          if (!lease) waiting.resolve();
          return lease;
        },
      );

      const contender = withMarkdownMutationLock(filePath, async () => "deleted");
      await waiting.promise;
      releaseSession();
      holder.release();
      holder = undefined;

      assert.equal(await contender, "deleted");
      assert.equal(
        cachedDb(shared),
        null,
        "last-session teardown must close the coordinator after the pending acquisition settles",
      );
      assert.notEqual(AtomicLockCoordinator.shared(dbPath), shared);
    } finally {
      holder?.release();
      releaseSession();
      rmTestDirSync(tmpDir);
    }
  });
});
