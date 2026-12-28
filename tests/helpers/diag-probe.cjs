// Throwaway: logs synchronous operations that block, and counts commits.
const cp=require('node:child_process'); const {syncBuiltinESMExports}=require('node:module');
const t0=Date.now(); const log=[]; let commits=0, commitMs=0;
const note=(k,ms,err)=>{ if(ms>250||err) log.push(`${Date.now()}|${k}|${Math.round(ms)}ms${err?'|'+(err.code||err.message):''}`); };
const wrap=(k,f)=>{const s=performance.now();try{const r=f();note(k,performance.now()-s);return r;}catch(e){note(k,performance.now()-s,e);throw e;}};
const ss=cp.spawnSync; cp.spawnSync=function(...a){return wrap('spawnSync '+a[0]+' '+String((a[1]||[]).at(-1)).slice(0,30),()=>ss.apply(this,a));}; syncBuiltinESMExports();
const s=require('node:sqlite'); const D=s.DatabaseSync.prototype;
const kind=(db)=>{let l='';try{l=db.location()||''}catch{}return /locks\.sqlite/.test(l)?'lock':'main';};
const ex=D.exec; D.exec=function(q){const c=/^\s*COMMIT/i.test(q);const b=performance.now();try{return wrap(kind(this)+' '+q.trim().slice(0,28).replace(/\s+/g,' '),()=>ex.call(this,q));}finally{if(c){commits++;commitMs+=performance.now()-b;}}};
const pr=D.prepare; D.prepare=function(q){const st=pr.call(this,q);const db=this;for(const m of ['run','get','all']){const f=st[m];st[m]=function(...a){return wrap(kind(db)+'.'+m+' '+q.trim().slice(0,28).replace(/\s+/g,' '),()=>f.apply(st,a));};}return st;};
let last=Date.now(); setInterval(()=>{const n=Date.now();if(n-last>400)log.push(`${n}|event loop blocked|${n-last}ms`);last=n;},50).unref();
const flush=()=>{process.stderr.write('PROBE '+JSON.stringify({commits,commitMs:Math.round(commitMs),log:log.slice(0,60)})+'\n');log.length=0;};
setInterval(flush,2000).unref(); process.on('exit',flush);
if(process.env.OLD_RENEW==='1') globalThis.__OLD_RENEW=true;
