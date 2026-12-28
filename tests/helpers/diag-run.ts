import { it } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
export function diag(): void {
  it('full vs normal', { timeout: 238_000 }, async () => {
    const stop = Date.now() + Number(process.env.DIAG_MS || 165_000);
    for (let r = 0; Date.now() < stop; r++) {
      const normal = r % 2 === 1;
      const t = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-')); const sd = path.join(t, 'sessions', 'project-a'); fs.mkdirSync(sd, { recursive: true });
      for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(sd, `s-${i}.jsonl`), [{ type: 'session', id: `s-${i}`, timestamp: '2026-05-03T00:00:00Z', cwd: '/w' }, { type: 'message', id: `m${i}`, parentId: null, timestamp: '2026-05-03T00:01:00Z', message: { role: 'user', content: [{ type: 'text', text: `h ${i}` }], timestamp: 1 } }].map((x) => JSON.stringify(x)).join('\n'));
      const cfg = { sessionsDir: path.join(t, 'sessions'), memoryDir: path.join(t, 'memory'), leaseStaleMs: 5000, leaseHeartbeatMs: 500, pollIntervalMs: 20, progressIntervalMs: 20, batchYieldMs: 100, maxFilesPerBatch: 50 };
      const ws = Array.from({ length: 5 }, () => {
        const c = spawn(process.execPath, ['--require', path.resolve('tests/helpers/diag-probe.cjs'), '--import', 'tsx', 'tests/helpers/session-backfill-worker.ts', JSON.stringify(cfg)], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, SYNC_NORMAL: normal ? '1' : '0' } });
        const w = { c, ready: false, done: '', err: '', closed: false }; let b = '';
        c.on('close', () => { w.closed = true; });
        c.stderr.on('data', (d) => { w.err += d; });
        c.stdout.on('data', (d) => { b += d; let n; while ((n = b.indexOf('\n')) >= 0) { const e = JSON.parse(b.slice(0, n)); b = b.slice(n + 1); if (e.type === 'ready') w.ready = true; if (e.type === 'done' || e.type === 'error') w.done = e.type + ':' + (e.stats?.sessions ?? e.message); } });
        return w;
      });
      while (!ws.every((w) => w.ready)) await new Promise((x) => setTimeout(x, 10));
      const s0 = Date.now(); ws.forEach((w) => w.c.stdin.end('\n'));
      while (!ws.every((w) => w.done) && Date.now() - s0 < 60_000) await new Promise((x) => setTimeout(x, 10));
      const total = Date.now() - s0;
      for (const e = Date.now() + 3000; !ws.every((w) => w.closed) && Date.now() < e;) await new Promise((x) => setTimeout(x, 20));
      const p = ws.map((w) => { const l = w.err.split('\n').find((x) => x.startsWith('PROBE ')); return l ? JSON.parse(l.slice(6)) : null; });
      console.log('DIAG ' + JSON.stringify({ mode: normal ? 'normal' : 'full', total, done: ws.map((w) => w.done), p }));
      ws.forEach((w) => w.c.kill('SIGKILL'));
      try { fs.rmSync(t, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
    }
  });
}
