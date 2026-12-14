// Internal row normalization shared across job-ledger PostgreSQL and managed RPC helpers.

export function plainRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return { ...(value as Record<string, unknown>) };
}

export function firstRpcRow(data: unknown): Record<string, unknown> | null {
  if (Array.isArray(data)) {
    return plainRecord(data[0]);
  }
  return plainRecord(data);
}
