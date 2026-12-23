import { Socket } from 'node:net';
import pg from 'pg';

/** Whether the store's database answers now. Callers that arrive during a probe share its answer.
 * Each probe has its own connection, and that connection is gone before the next probe starts. */
export function databaseHealth(connectionString: string, limitMs = 2000): () => Promise<boolean> {
  let running: Promise<boolean> | undefined;
  const probe = async () => {
    const socket = new Socket();
    const client = new pg.Client({ connectionString, stream: () => socket });
    // A connection that breaks between two steps reports here, not only to the waiting step.
    client.on('error', () => {});
    const answer = (async () => {
      await client.connect();
      await client.query('SELECT 1');
      return true;
    })().catch(() => false);
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), limitMs); });
    try {
      const healthy = await Promise.race([answer, limit]);
      // A slow goodbye does not change the answer, and the socket goes either way.
      if (healthy) await Promise.race([client.end().catch(() => {}), limit]);
      return healthy;
    }
    finally { clearTimeout(timer); socket.destroy(); }
  };
  return () => running ??= probe().catch(() => false).finally(() => { running = undefined; });
}
