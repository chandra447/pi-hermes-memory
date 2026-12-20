import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { loadConfig } from '../../src/config.js';
import { MemoryStore } from '../../src/store/memory-store.js';
import { AtomicLockCoordinator } from '../../src/store/atomic-lock-coordinator.js';

it('shutdown cancels consolidation without putting the next session on cooldown', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sweep-abort-'));
  t.after(async () => {
    AtomicLockCoordinator.closeHandles();
    await rm(root, { recursive: true, force: true });
  });
  const config = {
    ...loadConfig(join(root, 'config.json')),
    memoryDir: join(root, 'memory'),
    memoryMode: 'policy-only' as const,
    memoryOverflowStrategy: 'auto-consolidate' as const,
    memoryCharLimit: 100,
    autoConsolidate: true,
    overflowGraceMs: 0,
  };
  const controller = new AbortController();
  const first = new MemoryStore(config);
  let received: AbortSignal | undefined;
  first.setConsolidator(async (_target, signal) => {
    received = signal;
    controller.abort();
    return { consolidated: false, error: 'cancelled' };
  });
  await first.loadFromDisk();
  assert.equal((await first.add('memory', 'remember this '.repeat(15))).success, true);
  const interrupted = await first.runOverflowSweep(controller.signal);
  assert.equal(received, controller.signal);
  assert.equal(interrupted.attempted, 1);
  assert.equal(interrupted.failed, 0);
  const next = new MemoryStore(config);
  next.setConsolidator(async () => ({ consolidated: true }));
  await next.loadFromDisk();
  assert.equal((await next.runOverflowSweep()).consolidated, 1);
});
