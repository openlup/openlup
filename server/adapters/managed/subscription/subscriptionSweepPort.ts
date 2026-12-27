export interface SweptRow {
  subscriptionId: string;
  orderId: string | null;
}

export interface OrphanedFailedCycleRepairResult {
  ok: boolean;
  scanned: number;
  repaired: number;
  skipped: number;
  failed: number;
}

type RpcClient = {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { message?: string } | null }>;
};

export function createManagedSubscriptionSweepPort(client: RpcClient) {
  return {
    async sweep(input: { olderThan: string; limit: number }): Promise<SweptRow[]> {
      const { data, error } = await client.rpc("subscription_sweep_unpaid_provisional", {
        p_idempotency_prefix: "subscription-sweep-run",
        p_older_than: input.olderThan,
        p_limit: input.limit,
      });
      if (error) throw new Error(`rpc_sweep: ${error.message ?? "unknown"}`);
      return parseSwept(data);
    },
    async repairOrphanedFailedCycles(
      input: { limit?: number; now?: string } = {},
    ): Promise<OrphanedFailedCycleRepairResult> {
      const { data, error } = await client.rpc("subscription_repair_orphaned_failed_cycles", {
        p_limit: input.limit ?? 50,
        ...(input.now ? { p_now: input.now } : {}),
      });
      if (error) throw new Error(`rpc_repair_orphaned_failed_cycles: ${error.message ?? "unknown"}`);
      const payload = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
      return {
        ok: payload.ok === true,
        scanned: typeof payload.scanned === "number" ? payload.scanned : 0,
        repaired: typeof payload.repaired === "number" ? payload.repaired : 0,
        skipped: typeof payload.skipped === "number" ? payload.skipped : 0,
        failed: typeof payload.failed === "number" ? payload.failed : 0,
      };
    },
  };
}

function parseSwept(data: unknown): SweptRow[] {
  const sweep = (data as { sweep?: { swept?: unknown } } | null)?.sweep?.swept;
  if (!Array.isArray(sweep)) return [];
  return sweep
    .filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
    .map((row) => ({
      subscriptionId: typeof row.subscriptionId === "string" ? row.subscriptionId : "",
      orderId: typeof row.orderId === "string" ? row.orderId : null,
    }))
    .filter((row) => row.subscriptionId.length > 0);
}
