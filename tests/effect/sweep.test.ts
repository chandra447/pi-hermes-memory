import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { loadConfig } from '../../src/config.js';
import { MemoryStore } from '../../src/store/memory-store.js';
import { DatabaseManager } from '../../src/store/db.js';
import { AtomicLockCoordinator } from '../../src/store/atomic-lock-coordinator.js';
import { runAutomaticSweep } from '../../src/handlers/consolidation-sweep.js';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { ConsolidationProposalRequest, ProposalOutcome } from '../../src/handlers/consolidation-proposal.js';

it('shutdown cancels consolidation without putting the next session on cooldown', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sweep-abort-'));
  const dbManager = new DatabaseManager(join(root, 'memory'));
  dbManager.setQuickCheckOnOpen(false);
  t.after(async () => {
    dbManager.close();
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
    consolidationTimeoutMs: 30_000,
  };
  const controller = new AbortController();
  const first = new MemoryStore(config);
  first.setConsolidator(async () => ({ consolidated: false }));
  let received: AbortSignal | undefined;
  await first.loadFromDisk();
  assert.equal((await first.add('memory', 'remember this '.repeat(15))).success, true);
  const interrupted = await runAutomaticSweep(
    {} as ExtensionAPI,
    first,
    config,
    dbManager,
    controller.signal,
    undefined,
    {
      requestProposal: async (req: ConsolidationProposalRequest): Promise<ProposalOutcome> => {
        received = req.signal;
        controller.abort();
        return {
          ok: false,
          reason: 'cancelled',
          message: 'proposal request was cancelled',
          retryable: false,
          elapsedMs: 0,
        };
      },
    },
  );
  assert.equal(received, controller.signal);
  assert.equal(interrupted.attempted, 1);
  assert.equal(interrupted.failed, 0);

  const next = new MemoryStore(config);
  next.setConsolidator(async () => ({ consolidated: false }));
  await next.loadFromDisk();
  const completed = await runAutomaticSweep(
    {} as ExtensionAPI,
    next,
    config,
    dbManager,
    undefined,
    undefined,
    {
      requestProposal: async (req: ConsolidationProposalRequest): Promise<ProposalOutcome> => ({
        ok: true,
        edits: req.entries.map(entry => ({ action: 'remove' as const, oldText: entry })),
        transport: 'direct',
        elapsedMs: 5,
      }),
    },
  );
  assert.equal(completed.consolidated, 1);
  assert.equal(next.getMemoryEntries().length, 0);
});
