import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

it('reload drops idle lock connections only after the last SDK session ends', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-lock-reload-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'hermes-memory-config.json'), JSON.stringify({
    lazyInitialization: true, flushOnShutdown: false, reviewEnabled: false, skillsEnabled: false,
  }));
  // The extension captures PI_CODING_AGENT_DIR at import time. Bind it to the disposable root first.
  const { default: register } = await import('../../src/index.js');
  const { AtomicLockCoordinator } = await import('../../src/store/atomic-lock-coordinator.js');
  const db = join(root, '.pi-hermes-locks.sqlite');
  const ctx = { cwd: root, hasUI: false, sessionManager: { getBranch: () => [], getSessionFile: () => undefined } };
  async function start() {
    type Handler = (event: object, context: typeof ctx) => unknown;
    const handlers: Record<string, Handler[]> = {};
    register({
      on(event: string, handler: Handler) { (handlers[event] ??= []).push(handler); },
      registerTool() {}, registerCommand() {},
    } as unknown as ExtensionAPI);
    for (const handle of handlers.session_start) await handle({}, ctx);
    return async () => {
      for (const handle of handlers.session_shutdown) await handle({ reason: 'reload' }, ctx);
    };
  }
  for (let cycle = 0; cycle < 2; cycle++) {
    const stopFirst = await start();
    const stopSecond = await start();
    const shared = AtomicLockCoordinator.shared(db);
    const lease = shared.tryAcquire('edit', { staleMs: 300_000 });
    assert.ok(lease);
    await stopFirst();
    assert.equal(AtomicLockCoordinator.shared(db), shared);
    assert.equal(lease.renew(), true);
    lease.release();
    await stopSecond();
    assert.notEqual(AtomicLockCoordinator.shared(db), shared);
  }
});
