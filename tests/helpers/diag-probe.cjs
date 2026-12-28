// Throwaway: optional synchronous=NORMAL after each WAL switch, plus write/block timing.
const s=require('node:sqlite'); const D=s.DatabaseSync.prototype; const normal=process.env.SYNC_NORMAL==='1';
let commits=0, commitMs=0, commitMax=0, slow=0, blockMax=0, blocks=0, seen=new Set();
const ex=D.exec; D.exec=function(q){const c=/^\s*COMMIT/i.test(q);const b=performance.now();try{return ex.call(this,q);}finally{const d=performance.now()-b;if(c){commits++;commitMs+=d;commitMax=Math.max(commitMax,d);if(d>250)slow++;}
 if(/journal_mode\s*=\s*WAL/i.test(q)){if(normal)ex.call(this,'PRAGMA synchronous = NORMAL');seen.add(this.prepare('PRAGMA synchronous').get().synchronous);}}};
let last=performance.now(); setInterval(()=>{const n=performance.now();const d=n-last-20;if(d>250){blocks++;blockMax=Math.max(blockMax,d);}last=n;},20).unref();
process.stdin.once('data',()=>{blocks=0;blockMax=0;last=performance.now();});
process.on('exit',()=>process.stderr.write('PROBE '+JSON.stringify({sync:[...seen],commits,commitMs:Math.round(commitMs),commitMax:Math.round(commitMax),slow,blocks,blockMax:Math.round(blockMax)})+'\n'));
