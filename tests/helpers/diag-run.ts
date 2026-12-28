import { it } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
export function diag(old: boolean): void {
  it(`stress ${old ? 'old' : 'new'} renewal`, { timeout: 235_000 }, async () => {
    const stop = Date.now() + 165_000; const times: number[] = [];
    for (let r = 0; Date.now() < stop; r++) {
      const t = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-')); const sd = path.join(t, 'sessions', 'project-a'); fs.mkdirSync(sd, { recursive: true });
      for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(sd, `s-${i}.jsonl`), [{ type: 'session', id: `s-${i}`, timestamp: '2026-05-03T00:00:00Z', cwd: '/w' }, { type: 'message', id: `m${i}`, parentId: null, timestamp: '2026-05-03T00:01:00Z', message: { role: 'user', content: [{ type: 'text', text: `h ${i}` }], timestamp: 1 } }].map((x) => JSON.stringify(x)).join('\n'));
      const cfg = { sessionsDir: path.join(t, 'sessions'), memoryDir: path.join(t, 'memory'), leaseStaleMs: 5000, leaseHeartbeatMs: 500, pollIntervalMs: 20, progressIntervalMs: 20, batchYieldMs: 100, maxFilesPerBatch: 50 };
      const ws = Array.from({ length: 5 }, () => {
        const c = spawn(process.execPath, ['--require', path.resolve('tests/helpers/diag-probe.cjs'), '--import', 'tsx', 'tests/helpers/session-backfill-worker.ts', JSON.stringify(cfg)], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OLD_RENEW: old ? '1' : '0' } });
        const w = { c, ev: [] as any[], err: '' }; let b = '';
        c.stderr.on('data', (d) => { w.err += d; });
        c.stdout.on('data', (d) => { b += d; let n; while ((n = b.indexOf('\n')) >= 0) { const e = JSON.parse(b.slice(0, n)); b = b.slice(n + 1); e.t = Date.now(); w.ev.push(e); } });
        return w;
      });
      const fin = (w: any) => w.ev.find((e: any) => e.type === 'done' || e.type === 'error');
      while (!ws.every((w) => w.ev.length > 0)) await new Promise((x) => setTimeout(x, 10));
      const s0 = Date.now(); ws.forEach((w) => w.c.stdin.end('\n'));
      while (!ws.every(fin) && Date.now() - s0 < 45_000) await new Promise((x) => setTimeout(x, 10));
      const total = Date.now() - s0; times.push(total); await new Promise((x) => setTimeout(x, 300));
      if (total > 9_000 || r === 0) {
        console.log(`DIAG round ${r} total=${total}`);
        ws.forEach((w, i) => {
          const d = fin(w); const pg = w.ev.filter((e) => e.type === 'progress');
          let prev = ''; const phases = pg.filter((e) => { const k = `${e.progress.remote ? 'R' : 'L'}-${e.progress.phase}`; const x = k !== prev || e.progress.done % 50 === 0; prev = k; return x; }).map((e) => `${e.t - s0}:${e.progress.remote ? 'R' : 'L'}-${e.progress.phase}-${e.progress.done}`);
          console.log(`DIAG  w${i} pid=${w.c.pid} done=${d ? d.t - s0 : 'STUCK'} ${JSON.stringify(d?.finalProgress ?? d?.message ?? null)} notes=${JSON.stringify(d?.notifications ?? [])}`);
          console.log(`DIAG    phases ${phases.slice(0, 30).join(' ')}`);
          for (const line of w.err.split('\n').filter((l) => l.startsWith('PROBE '))) { const p = JSON.parse(line.slice(6)); if (p.log.length) console.log(`DIAG    ops ${p.log.map((l: string) => { const [a, ...z] = l.split('|'); return `@${Number(a) - s0} ${z.join(' ')}`; }).join(' ; ')}`); }
          const lp = w.err.split('\n').filter((l) => l.startsWith('PROBE ')).at(-1); if (lp) { const p = JSON.parse(lp.slice(6)); console.log(`DIAG    commits=${p.commits} commitMs=${p.commitMs}`); }
        });
      }
      ws.forEach((w) => w.c.kill('SIGKILL')); await new Promise((x) => setTimeout(x, 300));
      try { fs.rmSync(t, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
    }
    console.log(`DIAG SUMMARY ${old ? 'old' : 'new'} rounds=${times.length} ms=${times.join(',')}`);
  });
}
