import { it } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { createMaintenanceStatus, MAINTENANCE_STATUS_SLOT } from '../../src/handlers/maintenance-status.js';
import { DatabaseManager } from '../../src/store/db.js';
import { readActiveSessionHistoryProgress } from '../../src/store/session-history-owner.js';
import { rmTestDirSync } from '../helpers/cleanup.js';

it('observes a real importer across local pause, owner death and takeover', { timeout: 20000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'maintenance-observer-'));
  const children = new Set<() => Promise<void>>();
  const dir = join(root, 'sessions', 'workspace');
  mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  for (let i = 0; i < 4; i++) {
    const entries = [
      { type: 'session', id: `s${i}`, cwd: root, timestamp },
      { type: 'message', id: `m${i}`, parentId: null, timestamp,
        message: { role: 'user', content: 'private history', timestamp: Date.now() } },
    ];
    writeFileSync(join(dir, `s${i}.jsonl`), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  }
  const db = new DatabaseManager(join(root, 'memory'));
  const messages: string[] = [];
  const statusWrites: Array<[string, string | undefined]> = [];
  // Minimal SDK surface used by status and notification rendering.
  const ctx = { hasUI: true, ui: {
    notify(message: string) { messages.push(message); },
    setStatus(key: string, value?: string) { statusWrites.push([key, value]); },
  } } as unknown as ExtensionCommandContext;
  let command!: Parameters<ExtensionAPI['registerCommand']>[1];
  let pauses = 0;
  const observer = createMaintenanceStatus({ registerCommand(_name, options) { command = options; } }, {
    pause() { pauses++; }, resume() {},
    readRemote() {
      const progress = readActiveSessionHistoryProgress(db);
      return progress ? [{ key: 'history', progress }] : [];
    },
  });
  observer.bind(ctx);
  t.after(async () => {
    observer.close();
    await Promise.all([...children].map(stop => stop()));
    db.close();
    rmTestDirSync(root);
  });
  async function show() {
    await command.handler('status', ctx);
    const text = messages.at(-1)!;
    assert.ok(!text.includes(root) && !text.includes('private history'));
    return text;
  }
  async function startOwner() {
    const child = fork(new URL('../helpers/maintenance-owner-child.ts', import.meta.url), [root], {
      execArgv: process.versions.bun ? [] : ['--import', 'tsx'], timeout: 15000,
    });
    const closed = once(child, 'close');
    async function stop() {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await closed;
    }
    children.add(stop);
    async function waitForPublication() {
      const [event] = await Promise.race([once(child, 'message'), closed]);
      assert.equal(event, 'published');
    }
    await waitForPublication();
    return { stop, async advance() {
      const published = waitForPublication();
      child.send('continue');
      await published;
    } };
  }
  const owner = await startOwner();
  assert.match(await show(), /history \(other session\): indexing 1\/4/);
  await command.handler('pause', ctx);
  await command.handler('pause', ctx);
  assert.equal(pauses, 1);
  await owner.advance();
  assert.match(await show(), /State: paused[\s\S]+history \(other session\): indexing 2\/4/);
  await owner.stop();
  assert.doesNotMatch(await show(), /indexing 2\/4/);
  const successor = await startOwner();
  observer.bind({ ...ctx });
  assert.deepEqual(statusWrites.at(-1), [MAINTENANCE_STATUS_SLOT, undefined]);
  assert.match(await show(), /history \(other session\): indexing 1\/2/);
  await successor.stop();
});
