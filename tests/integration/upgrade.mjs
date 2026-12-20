// Invoked in a fresh Node process per phase by check-production-install.mjs.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';

const [install, phase, mode] = process.argv.slice(2);
const root = process.env.PI_CODING_AGENT_DIR;
assert.ok(['eager', 'lazy'].includes(mode) && ['seed', 'upgrade', 'restart'].includes(phase));
assert.equal(root, join(install, '..', mode));
const cwd = join(root, 'workspace');
const config = join(root, 'hermes-memory-config.json');
if (phase === 'seed') {
  await mkdir(join(cwd, '.git'), { recursive: true });
  await writeFile(config, JSON.stringify({
    lazyInitialization: mode === 'lazy', reviewEnabled: false, correctionDetection: false,
    flushOnShutdown: false, flushOnCompact: false, autoConsolidate: false,
  }));
}
const previous = await readFile(config, 'utf8');
const sdk = import.meta.resolve('@earendil-works/pi-coding-agent');
const { loadExtensions } = await import(new URL('./core/extensions/loader.js', sdk).href);
const entry = join(install, 'node_modules/pi-hermes-memory/src/index.ts');
const loaded = await loadExtensions([entry], cwd);
assert.deepEqual(loaded.errors, []);
const [extension] = loaded.extensions;
const sessionManager = SessionManager.create(cwd, join(root, 'sessions', 'workspace'));
const ctx = { cwd, sessionManager, hasUI: false, isProjectTrusted: () => true };
async function emit(name, data) {
  for (const handler of extension.handlers.get(name) ?? []) await handler({ type: name, ...data }, ctx);
}
async function call(name, args) {
  const result = await extension.tools.get(name).definition.execute(name, args, undefined, undefined, ctx);
  if (phase === 'seed' && name === 'session_search' && result.details?.message?.startsWith('No sessions indexed yet.')) return result;
  assert.equal(result.isError ?? false, false, JSON.stringify(result));
  assert.notEqual(result.details?.success, false, JSON.stringify(result));
  return result;
}
const memories = { memory: 'orchidglobal', user: 'orchidprofile', project: 'orchidproject' };
await emit('session_start');
try {
  for (const [target, token] of Object.entries(memories)) {
    if (phase === 'seed') await call('memory_add', { target, content: `${token} durable preference` });
    const query = phase === 'restart' && target === 'memory' ? 'orchidupdated' : token;
    const result = await call('memory_search', { query, target });
    assert.equal(result.details.count, 1, `${phase} ${target}: ${JSON.stringify(result)}`);
    assert.match(result.content[0].text, new RegExp(`${query} durable preference`));
  }
  if (phase === 'upgrade') {
    await call('memory_replace', { target: 'memory', old_text: memories.memory, content: 'orchidupdated durable preference' });
  }
  if (phase === 'restart') {
    assert.equal((await call('memory_search', { query: memories.memory })).details.count, 0);
  }
  if (phase !== 'seed') {
    const history = await call('session_search', { query: 'orchidseed' });
    assert.match(history.content[0].text, /orchidseed historical decision/);
  }
  const query = `orchid${phase}`;
  const message = { role: 'user', content: `${query} historical decision`, timestamp: Date.now() };
  // Pi emits message_end before persisting. The assistant turn flushes the JSONL file.
  const start = performance.now();
  await emit('message_end', { message });
  sessionManager.appendMessage(message);
  sessionManager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Recorded.' }],
    timestamp: Date.now(), api: 'openai-completions', provider: 'test', model: 'fixture', stopReason: 'stop',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  let result;
  do {
    await delay(20);
    result = await call('session_search', { query });
  } while (!result.details.count && performance.now() - start < 3000);
  assert.match(result.content[0].text, new RegExp(`${query} historical decision`));
  console.log(`${mode} ${phase}: live session searchable after ${Math.round(performance.now() - start)} ms`);
} finally {
  await emit('session_shutdown', { reason: 'quit' });
}
assert.equal(await readFile(config, 'utf8'), previous);
