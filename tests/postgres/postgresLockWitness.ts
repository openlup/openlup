import type { PoolClient } from "pg";
import { expect } from "vitest";

export async function postgresBackendPid(client: PoolClient): Promise<number> {
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return rows[0].pid;
}

export async function waitForPostgresBlocker(
  observer: PoolClient,
  waiterPid: number,
  blockerPid: number,
  timeout = 5_000,
): Promise<void> {
  await expect.poll(async () => {
    const { rows } = await observer.query<{ blocked: boolean }>(
      "SELECT $2::integer = ANY(pg_blocking_pids($1)) AS blocked",
      [waiterPid, blockerPid],
    );
    return rows[0].blocked;
  }, { timeout, message: `PostgreSQL session ${waiterPid} waits on session ${blockerPid}` }).toBe(true);
}

export async function releasePostgresBlocker(blocker: PoolClient): Promise<void> {
  let discard = true;
  try {
    await blocker.query("ROLLBACK");
    discard = false;
  } finally {
    blocker.release(discard);
  }
}
