import { once } from 'node:events';
import { join } from 'node:path';
import { DatabaseManager } from '../../src/store/db.ts';
import { runSessionHistory } from '../../src/store/session-history-owner.ts';

// Stop after publication, while the real history owner still holds its lease.
const root = process.argv[2]!;
const db = new DatabaseManager(join(root, 'memory'));
try {
  const outcome = await runSessionHistory(db, {
    sessionsDir: join(root, 'sessions'),
    mode: 'incremental',
    maxFilesPerBatch: 1,
    async batchYield() {
      const next = once(process, 'message');
      process.send?.('published');
      await next;
    },
  });
  process.send?.(outcome.status);
} finally {
  db.close();
  process.disconnect?.();
}
